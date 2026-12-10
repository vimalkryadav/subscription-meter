package dev.subscriptionmeter.messaging;

import org.apache.kafka.clients.admin.*;
import org.apache.kafka.common.TopicPartition;
import java.time.*;
import java.util.*;
import java.util.concurrent.TimeUnit;

/** Explicit maintenance: the canonical worker's committed offsets are the hard deletion ceiling. */
public final class AuditCommittedPruner {
    /**
     * Kafka history kept by scheduled maintenance ({@code --prune-committed}). Records newer than this stay
     * in Kafka even once projected; at doubled peak traffic 3h plus one 15-minute timer interval stays well
     * below the 512 MiB pressure prune and the 768 MiB admission guard.
     */
    public static final Duration SCHEDULED_HISTORY=Duration.ofHours(3);
    private AuditCommittedPruner(){ }
    public static void prune(Admin admin,String topic,String group,Duration keepHistory)throws Exception{
        if(keepHistory.isNegative())throw new IllegalArgumentException("Invalid history retention");
        var description=admin.describeTopics(List.of(topic)).allTopicNames().get(5,TimeUnit.SECONDS).get(topic);
        var committed=admin.listConsumerGroupOffsets(group).partitionsToOffsetAndMetadata().get(5,TimeUnit.SECONDS);
        Map<TopicPartition,OffsetSpec> starts=new HashMap<>(),ends=new HashMap<>(),history=new HashMap<>();
        for(var p:description.partitions()){
            var tp=new TopicPartition(topic,p.partition());starts.put(tp,OffsetSpec.earliest());ends.put(tp,OffsetSpec.latest());
            history.put(tp,OffsetSpec.forTimestamp(Instant.now().minus(keepHistory).toEpochMilli()));
        }
        var earliest=admin.listOffsets(starts).all().get(5,TimeUnit.SECONDS);
        var latest=admin.listOffsets(ends).all().get(5,TimeUnit.SECONDS);
        var boundary=keepHistory.isZero()?latest:admin.listOffsets(history).all().get(5,TimeUnit.SECONDS);
        Map<TopicPartition,RecordsToDelete> delete=new HashMap<>();
        for(var tp:starts.keySet()){
            var offset=committed.get(tp);
            if(offset==null)throw new IllegalStateException("Unsafe or missing consumer watermark");
            long before=deleteBefore(offset.offset(),earliest.get(tp).offset(),latest.get(tp).offset(),boundary.get(tp).offset());
            if(before>earliest.get(tp).offset())delete.put(tp,RecordsToDelete.beforeOffset(before));
        }
        if(!delete.isEmpty())admin.deleteRecords(delete).all().get(10,TimeUnit.SECONDS);
    }
    /**
     * First offset to keep in one partition. The committed offset (next record the worker will project) is
     * the hard ceiling, so a lagging worker only shrinks what is removed. {@code historyOffset} is the first
     * record newer than the kept history, or negative when none is that new.
     */
    public static long deleteBefore(long committed,long earliest,long latest,long historyOffset){
        if(committed<earliest||committed>latest)throw new IllegalStateException("Unsafe or missing consumer watermark");
        return Math.min(committed,historyOffset<0?latest:historyOffset);
    }
}
