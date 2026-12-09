package dev.subscriptionmeter.messaging;

import dev.subscriptionmeter.audit.AuditUnavailableException;
import dev.subscriptionmeter.messaging.KafkaAuditSafetyGuard.BacklogWatch;
import dev.subscriptionmeter.messaging.KafkaAuditSafetyGuard.Reason;
import java.util.*;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionTemplate;
import static org.assertj.core.api.Assertions.*;

class AuditBacklogTest {
    static final long SECOND=TimeUnit.SECONDS.toNanos(1);

    @Test void aBurstThatTheWorkerIsDrainingIsNeverRefused(){
        var watch=new BacklogWatch(500_000,120);
        long committed=0,published=0;
        // Ten minutes at ten times the measured peak: the backlog grows to tens of thousands while the worker keeps committing.
        for(int probe=0;probe<2400;probe++){
            published+=40;committed+=10;
            assertThat(watch.check(published-committed,committed,probe*SECOND/4)).isNull();
        }
        assertThat(published-committed).isGreaterThan(4096); // the old fixed limit would have refused here
    }

    @Test void aWorkerThatStopsCommittingStopsAdmissionAfterTheStallWindow(){
        var watch=new BacklogWatch(500_000,120);
        assertThat(watch.check(0,1000,0)).isNull();
        for(long t=1;t<=120;t++)assertThat(watch.check(t*50,1000,t*SECOND)).isNull();
        assertThat(watch.check(6050,1000,121*SECOND)).isEqualTo(Reason.WORKER_STALLED);
        // The worker comes back: admission resumes as soon as its offsets move.
        assertThat(watch.check(6000,1050,122*SECOND)).isNull();
    }

    @Test void anIdleTopicDoesNotCountAsAStall(){
        var watch=new BacklogWatch(500_000,120);
        for(long t=0;t<3600;t+=10)assertThat(watch.check(0,7,t*SECOND)).isNull();
        // The first record after an hour of quiet is not "two minutes without progress".
        assertThat(watch.check(1,7,3601*SECOND)).isNull();
        assertThat(watch.check(1,7,3700*SECOND)).isNull();
        assertThat(watch.check(1,7,3722*SECOND)).isEqualTo(Reason.WORKER_STALLED);
    }

    @Test void theBacklogLimitRemainsAHardBound(){
        var watch=new BacklogWatch(500_000,120);
        assertThat(watch.check(500_000,1,0)).isNull();
        assertThat(watch.check(500_001,2,SECOND)).isEqualTo(Reason.BACKLOG_LIMIT);
        assertThatThrownBy(()->new BacklogWatch(0,120)).isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(()->new BacklogWatch(10,0)).isInstanceOf(IllegalArgumentException.class);
    }

    @Test void reasonLabelsStayStableForMonitoring(){
        assertThat(Arrays.stream(Reason.values()).map(Enum::name).toList()).startsWith("WARMING_UP","READY","TOPIC_PARTITIONS","RETENTION_POLICY",
                "CONSUMER_WATERMARK","BACKLOG_LIMIT","DISK_HEADROOM","LOG_BUDGET","DEPENDENCY_UNAVAILABLE");
        assertThat(KafkaAuditSafetyGuard.DEFAULT_MAX_BACKLOG).isEqualTo(500_000);
    }

    @Test void theWorkerPollsWholeBatchesWithinABoundedFetch(){
        var limits=AuditWorkerMain.consumerLimits();
        assertThat(limits.get("max.poll.records")).isEqualTo(JdbcAuditProjector.MAX_BATCH).isEqualTo(256);
        int partition=(Integer)limits.get("max.partition.fetch.bytes"),total=(Integer)limits.get("fetch.max.bytes");
        // A maximum-size wire record (512 KiB) must fit one partition fetch, and the whole fetch must stay a small part of the 512 MiB heap.
        assertThat(partition).isGreaterThanOrEqualTo(512*1024).isLessThanOrEqualTo(total);
        assertThat(total).isLessThanOrEqualTo(16*1024*1024);
        assertThat(limits).containsEntry("enable.auto.commit",false).containsEntry("auto.offset.reset","none");
    }

    @Test void theProjectorTakesAFullPollInOneTransaction(){
        var transactions=new java.util.concurrent.atomic.AtomicInteger();
        var template=new TransactionTemplate(){
            @Override public void executeWithoutResult(java.util.function.Consumer<org.springframework.transaction.TransactionStatus> action){transactions.incrementAndGet();}
        };
        var projector=new JdbcAuditProjector(new JdbcTemplate(),template,0,0);
        var batch=new ArrayList<AuditEnvelope>();
        for(int i=0;i<=JdbcAuditProjector.MAX_BATCH;i++)
            batch.add(new AuditEnvelope(1,"r"+i+":RESULT","r"+i,"RESULT","2026-12-01T00:00:00Z",0,1,2,"abc","e30="));
        assertThatThrownBy(()->projector.acceptBatch(batch)).isInstanceOf(AuditUnavailableException.class);
        assertThat(transactions).hasValue(0);
        projector.acceptBatch(batch.subList(0,JdbcAuditProjector.MAX_BATCH));
        assertThat(transactions).hasValue(1);
    }
}
