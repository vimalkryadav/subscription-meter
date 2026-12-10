package dev.subscriptionmeter;

import dev.subscriptionmeter.messaging.AuditCommittedPruner;
import org.apache.kafka.clients.admin.*;
import org.apache.kafka.clients.consumer.OffsetAndMetadata;
import org.apache.kafka.common.KafkaFuture;
import org.apache.kafka.common.TopicPartition;
import org.apache.kafka.common.TopicPartitionInfo;
import org.junit.jupiter.api.Test;
import java.time.Duration;
import java.util.*;
import static org.assertj.core.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

class AuditCommittedPrunerTest {
    private static final String TOPIC="audit",GROUP="worker";
    private static final TopicPartition PARTITION=new TopicPartition(TOPIC,0);

    @Test void scheduledHistoryIsThreeHours(){
        assertThat(AuditCommittedPruner.SCHEDULED_HISTORY).isEqualTo(Duration.ofHours(3));
    }

    @Test void committedOffsetIsTheCeilingEvenWhenOlderHistoryIsEligible(){
        // Worker lags: history boundary (first record newer than 3h) is past what was projected.
        assertThat(AuditCommittedPruner.deleteBefore(40,10,100,70)).isEqualTo(40);
        // Worker is caught up: only history older than the kept window goes.
        assertThat(AuditCommittedPruner.deleteBefore(95,10,100,70)).isEqualTo(70);
        // No record is newer than the window: everything projected may go, nothing beyond it.
        assertThat(AuditCommittedPruner.deleteBefore(95,10,100,-1)).isEqualTo(95);
        assertThatThrownBy(()->AuditCommittedPruner.deleteBefore(5,10,100,70)).isInstanceOf(IllegalStateException.class);
        assertThatThrownBy(()->AuditCommittedPruner.deleteBefore(101,10,100,70)).isInstanceOf(IllegalStateException.class);
    }

    @Test void scheduledPruneDeletesOnlyProjectedRecordsOutsideTheKeptHistory()throws Exception{
        assertThat(prune(95L,70L)).isEqualTo(70);
        assertThat(prune(40L,70L)).isEqualTo(40); // lagging worker: unprojected records are never deleted
        assertThat(prune(10L,70L)).isNull();       // nothing projected beyond the log start
    }

    @Test void missingOrUnsafeWatermarkDeletesNothing(){
        assertThatThrownBy(()->prune(null,70L)).isInstanceOf(IllegalStateException.class);
        assertThatThrownBy(()->prune(150L,70L)).isInstanceOf(IllegalStateException.class);
    }

    /** Partition with log start 10 and end 100; returns the delete-before offset sent, or null if none. */
    private Long prune(Long committed,long historyOffset)throws Exception{
        var admin=mock(Admin.class);
        var topics=mock(DescribeTopicsResult.class);
        when(topics.allTopicNames()).thenReturn(KafkaFuture.completedFuture(Map.of(TOPIC,
            new TopicDescription(TOPIC,false,List.of(new TopicPartitionInfo(0,null,List.of(),List.of()))))));
        when(admin.describeTopics(anyCollection())).thenReturn(topics);
        var offsets=mock(ListConsumerGroupOffsetsResult.class);
        Map<TopicPartition,OffsetAndMetadata> watermark=new HashMap<>();
        if(committed!=null)watermark.put(PARTITION,new OffsetAndMetadata(committed));
        when(offsets.partitionsToOffsetAndMetadata()).thenReturn(KafkaFuture.completedFuture(watermark));
        when(admin.listConsumerGroupOffsets(GROUP)).thenReturn(offsets);
        when(admin.listOffsets(anyMap())).thenAnswer(call->{
            Map<TopicPartition,OffsetSpec> request=call.getArgument(0);
            var spec=request.get(PARTITION);
            long offset=spec instanceof OffsetSpec.EarliestSpec?10:spec instanceof OffsetSpec.LatestSpec?100:historyOffset;
            return new ListOffsetsResult(Map.of(PARTITION,KafkaFuture.completedFuture(
                new ListOffsetsResult.ListOffsetsResultInfo(offset,-1,Optional.empty()))));
        });
        var deleted=mock(DeleteRecordsResult.class);
        when(deleted.all()).thenReturn(KafkaFuture.completedFuture(null));
        List<Map<TopicPartition,RecordsToDelete>> sent=new ArrayList<>();
        when(admin.deleteRecords(anyMap())).thenAnswer(call->{sent.add(call.getArgument(0));return deleted;});
        AuditCommittedPruner.prune(admin,TOPIC,GROUP,AuditCommittedPruner.SCHEDULED_HISTORY);
        if(sent.isEmpty())return null;
        return sent.getFirst().get(PARTITION).beforeOffset();
    }
}
