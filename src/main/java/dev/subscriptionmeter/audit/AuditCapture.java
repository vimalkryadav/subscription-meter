package dev.subscriptionmeter.audit;

import io.micrometer.core.instrument.MeterRegistry;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.function.LongConsumer;
import dev.subscriptionmeter.usage.UsageObserver;
import java.nio.charset.StandardCharsets;
import java.util.*;

/** One per request. Persists complete SSE events, not arbitrary TCP chunk boundaries. */
public final class AuditCapture {
    private final AuditStore store;
    private final CredentialRedactor redact;
    private final MeterRegistry metrics;
    private final AuditContext context;
    private final long start = System.nanoTime();
    private final int requestBytes, maxBytes, maxEvents;
    private final ByteArrayOutputStream response = new ByteArrayOutputStream();
    private final ByteArrayOutputStream frame = new ByteArrayOutputStream();
    private long responseBytes, firstByteMs = -1, headersMs = -1;
    private int sequence, storedEvents, previousByte, capturedBytes;
    private boolean streaming, truncated, failed, discardFrame;
    private String responseHeaders = "{}", errorType = "", errorMessage = "";
    private boolean forwardingCompleted;
    @FunctionalInterface public interface Forwarder { void write(byte[] bytes,int length) throws IOException; }

    public AuditCapture(AuditStore store, CredentialRedactor redact, MeterRegistry metrics, AuditContext context,
                        String memberId, String mode, byte[] body, int maxBytes, int maxEvents) {
        this.store=store; this.redact=redact; this.metrics=metrics; this.context=context;
        this.requestBytes=body.length; this.maxBytes=maxBytes; this.maxEvents=maxEvents;
        // Fail closed before sending upstream if the request cannot be durably recorded.
        store.begin(context, memberId, mode, redact.headers(context.headers()), redact.query(context.query()),
                redact.payload(new String(body, StandardCharsets.UTF_8)));
    }
    private long elapsed() { return (System.nanoTime() - start) / 1_000_000; }
    public void headers(Map<String,List<String>> headers, boolean streaming) {
        this.streaming=streaming; this.responseHeaders=redact.headers(headers); headersMs=elapsed();
        store.headers(context.id(),responseHeaders,headersMs,streaming);
    }
    /** Share lease fencing, usage observation and acknowledged delivery across both relays. */
    public void forwardResponse(InputStream input, UsageObserver observer, Runnable checkLease,
                                Forwarder sink, LongConsumer recordForwarding) throws IOException {
        byte[] buffer = new byte[8192];
        long total = 0;
        for (int n; (n = input.read(buffer)) != -1;) {
            if (!streaming && (total += n) > 32 * 1024 * 1024) throw new IOException("Response size limit");
            observer.accept(buffer, n);
            checkLease.run();
            long started = System.nanoTime();
            try { forward(buffer, n, sink); }
            finally { recordForwarding.accept(started); }
        }
        long started = System.nanoTime();
        try { completeForwarding(sink); }
        finally { recordForwarding.accept(started); }
        if (!streaming) observer.finishJson();
    }

    public boolean requiresAcknowledgement() { return store.requiresAcknowledgedForwarding(); }

    /** Retain a compact substitute, preserving the actual wire size and first-byte timing. */
    public void observeReplacedBytes(int length) {
        if (firstByteMs < 0) firstByteMs = elapsed();
        responseBytes += length;
    }
    public void replacement(byte[] summary) throws IOException {
        Forwarder discard = (bytes, length) -> {};
        long original = responseBytes;
        try {
            forward(summary, summary.length, discard);
            completeForwarding(discard);
        } finally { responseBytes = original; }
    }

    /** Kafka mode holds only bounded frames and releases a batch after every acknowledgement. */
    public void forward(byte[] bytes,int length,Forwarder sink)throws IOException {
        if(!store.requiresAcknowledgedForwarding()){bytes(bytes,length);sink.write(bytes,length);return;}
        if(length<0 || length>bytes.length || length>65536)throw new AuditUnavailableException("Forward chunk exceeds bound");
        if(firstByteMs<0)firstByteMs=elapsed();
        responseBytes+=length;
        if((long)capturedBytes+length>maxBytes){truncated=true;throw new AuditUnavailableException("Complete capture response limit reached");}
        capturedBytes+=length;
        if(!streaming){response.write(bytes,0,length);return;}
        var batch=new ArrayList<AuditEvent>();
        var raw=new ByteArrayOutputStream();
        for(int i=0;i<length;i++){
            byte b=bytes[i];frame.write(b);
            if(frame.size()>524288){truncated=true;throw new AuditUnavailableException("Complete capture SSE frame limit reached");}
            if(b!='\r'){
                if(b=='\n' && previousByte=='\n'){
                    if(storedEvents+batch.size()>=maxEvents){truncated=true;throw new AuditUnavailableException("Complete capture event limit reached");}
                    batch.add(strictEvent(frame.toString(StandardCharsets.UTF_8),++sequence));
                    raw.writeBytes(frame.toByteArray());frame.reset();
                    if(batch.size()==64){release(batch,raw,sink);}
                }
                previousByte=b;
            }
        }
        release(batch,raw,sink);
    }
    private AuditEvent strictEvent(String text,int seq){
        String type="message";StringBuilder data=new StringBuilder();
        for(String line:text.split("\\r?\\n")){
            if(line.startsWith("event:"))type=line.substring(6).strip();
            if(line.startsWith("data:")){if(!data.isEmpty())data.append('\n');data.append(line.substring(5).stripLeading());}
        }
        if(data.isEmpty()){type="comment";data.append(text);}
        String safeType=redact.text(type);
        return new AuditEvent(context.id(),context.startedAt(),seq,elapsed(),safeType.substring(0,Math.min(100,safeType.length())),redact.payload(data.toString()),false);
    }
    private void release(List<AuditEvent> batch,ByteArrayOutputStream raw,Forwarder sink)throws IOException{
        if(batch.isEmpty())return;
        try{store.eventsBatch(List.copyOf(batch));}
        catch(RuntimeException e){captureFailed();throw new AuditUnavailableException("Response audit acknowledgement failed",e);}
        storedEvents+=batch.size();
        byte[] ready=raw.toByteArray();sink.write(ready,ready.length);
        batch.clear();raw.reset();
    }
    public void completeForwarding(Forwarder sink)throws IOException{
        if(!store.requiresAcknowledgedForwarding() || forwardingCompleted)return;
        forwardingCompleted=true;
        if(streaming){
            if(frame.size()>0){truncated=true;throw new AuditUnavailableException("Upstream ended with incomplete SSE frame");}
        }else{
            byte[] body=response.toByteArray();
            try{store.event(context.id(),context.startedAt(),++sequence,elapsed(),"response_body",redact.payload(new String(body,StandardCharsets.UTF_8)),false);storedEvents++;}
            catch(RuntimeException e){captureFailed();throw new AuditUnavailableException("Response audit acknowledgement failed",e);}
            sink.write(body,body.length);
        }
    }
    public void bytes(byte[] bytes, int length) {
        if (firstByteMs < 0) firstByteMs=elapsed();
        responseBytes += length;
        int remaining = maxBytes - capturedBytes;
        int capture = Math.min(length, remaining);
        if (capture < length) truncated=true;
        capturedBytes += capture;
        if (!streaming) response.write(bytes, 0, capture);
        if (!streaming) return;
        for (int i=0; i<capture; i++) {
            byte b=bytes[i];
            if (!discardFrame) frame.write(b);
            // SSE blank lines; CR bytes do not affect detection of LF LF.
            if (b != '\r') {
                if (b == '\n' && previousByte == '\n') {
                    if (!discardFrame) persistFrame(false);
                    frame.reset(); discardFrame=false;
                }
                previousByte=b;
            }
            if (frame.size() > 524288) { truncated=true; discardFrame=true; frame.reset(); }
        }
    }
    private void persistFrame(boolean partial) {
        if (frame.size()==0) return;
        sequence++;
        if (storedEvents >= maxEvents) { truncated=true; return; }
        String text=frame.toString(StandardCharsets.UTF_8);
        String type="message";
        StringBuilder data=new StringBuilder();
        for (String line : text.split("\\r?\\n")) {
            if (line.startsWith("event:")) type=line.substring(6).strip();
            if (line.startsWith("data:")) {
                if (!data.isEmpty()) data.append('\n');
                data.append(line.substring(5).stripLeading());
            }
        }
        if (data.isEmpty()) { type="comment"; data.append(text); }
        try {
            String safeType=redact.text(type);
            store.event(context.id(),context.startedAt(),sequence,elapsed(),safeType.substring(0, Math.min(safeType.length(),100)),
                    redact.payload(data.toString()),partial);
            storedEvents++;
        } catch (RuntimeException e) { captureFailed(); }
    }
    private void captureFailed() { failed=true; metrics.counter("meter.audit.failures").increment(); }
    public void error(Throwable error) {
        errorType=error.getClass().getSimpleName(); errorMessage=redact.text(error.getMessage());
    }
    public void finish(String state) {
        try { finishInternal(state); } catch (RuntimeException e) { captureFailed(); if(store.requiresAcknowledgedForwarding())throw e; }
    }
    private void finishInternal(String state) {
        if (streaming && frame.size()>0 && !discardFrame) persistFrame(true);
        String raw=response.toString(StandardCharsets.UTF_8);
        // SSE is represented by its individually redacted events. Storing raw SSE too could
        // bypass nested-field redaction. Non-streaming replies retain a redacted full body.
        String body=streaming ? "" : redact.payload(raw);
        Map<String,Object> fields=new HashMap<>();
        fields.put("capture_state",failed?"capture_error":truncated?"truncated":state);
        fields.put("response_headers",responseHeaders); fields.put("response_body",body);
        fields.put("response_bytes",responseBytes); fields.put("captured_bytes",capturedBytes);
        fields.put("request_bytes",requestBytes); fields.put("event_count",storedEvents);
        fields.put("truncated",truncated); fields.put("upstream_headers_ms",headersMs<0?null:headersMs);
        fields.put("first_byte_ms",firstByteMs<0?null:firstByteMs);
        fields.put("error_type",errorType); fields.put("error_message",errorMessage);
        try { store.finish(context.id(),fields); } catch (RuntimeException e) { captureFailed(); if(store.requiresAcknowledgedForwarding())throw e; }
        if (truncated) metrics.counter("meter.audit.truncated").increment();
    }
}
