package dev.portloom.runtime.execution;

import dev.portloom.core.exception.DomainValidationException;
import dev.portloom.core.model.EventEnvelope;
import dev.portloom.runtime.mapper.FieldAccessor;
import dev.portloom.runtime.registry.RouteRegistry;
import dev.portloom.runtime.spi.InboxStore;
import dev.portloom.runtime.spi.OutboxStore;
import dev.portloom.runtime.spi.UnitOfWork;
import dev.portloom.spec.model.MessageTriggerSpec;

import java.util.List;

/**
 * Dispatches inbound {@link EventEnvelope}s to matching {@code triggers.messages}
 * with atomic {@link InboxStore} deduplication, direct DLQ routing for validation errors,
 * and configurable retries for transient failures.
 */
public final class SubscriptionDispatcher {

    private final RouteRegistry registry;
    private final FlowExecutor flowExecutor;
    private final InboxStore inboxStore;
    private final OutboxStore outboxStore;
    private final UnitOfWork unitOfWork;

    public SubscriptionDispatcher(
            RouteRegistry registry,
            FlowExecutor flowExecutor,
            InboxStore inboxStore,
            OutboxStore outboxStore) {
        this(registry, flowExecutor, inboxStore, outboxStore, null);
    }

    public SubscriptionDispatcher(
            RouteRegistry registry,
            FlowExecutor flowExecutor,
            InboxStore inboxStore,
            OutboxStore outboxStore,
            UnitOfWork unitOfWork) {
        this.registry = registry;
        this.flowExecutor = flowExecutor;
        this.inboxStore = inboxStore;
        this.outboxStore = outboxStore;
        this.unitOfWork = unitOfWork;
    }

    public int dispatch(EventEnvelope envelope) {
        List<MessageTriggerSpec> triggers = registry.document().extension().triggers().messages();
        int handled = 0;
        for (MessageTriggerSpec trigger : triggers) {
            if (!trigger.channel().equals(envelope.channel()) || !trigger.eventType().equals(envelope.eventType())) {
                continue;
            }
            if (dispatchSingle(trigger, envelope)) {
                handled++;
            }
        }
        return handled;
    }

    private boolean dispatchSingle(MessageTriggerSpec trigger, EventEnvelope envelope) {
        String idempotencyKey = resolveIdempotencyKey(trigger, envelope);
        int maxAttempts = (trigger.resilience() == null || trigger.resilience().retry() == null)
                ? 1
                : Math.max(1, trigger.resilience().retry().maxAttempts());

        RuntimeException lastError = null;
        for (int attempt = 1; attempt <= maxAttempts; attempt++) {
            try {
                return executeAtomically(trigger, envelope, idempotencyKey);
            } catch (DomainValidationException ex) {
                recordDlq(trigger, envelope, idempotencyKey, ex.getMessage());
                return true;
            } catch (RuntimeException ex) {
                lastError = ex;
            }
        }
        if (lastError != null) {
            String reason = lastError.getMessage() == null ? lastError.toString() : lastError.getMessage();
            recordDlq(trigger, envelope, idempotencyKey, reason);
        }
        return true;
    }

    private boolean executeAtomically(MessageTriggerSpec trigger, EventEnvelope envelope, String idempotencyKey) {
        if (unitOfWork != null) {
            return unitOfWork.execute(() -> runOnce(trigger, envelope, idempotencyKey));
        }
        return runOnce(trigger, envelope, idempotencyKey);
    }

    private boolean runOnce(MessageTriggerSpec trigger, EventEnvelope envelope, String idempotencyKey) {
        if (inboxStore != null && !inboxStore.markIfAbsent(trigger.id(), idempotencyKey)) {
            return false;
        }
        Object key = trigger.target().keyFrom() == null
                ? null
                : FieldAccessor.readPath(envelope.payload(), trigger.target().keyFrom());
        ExecutionContext ctx = ExecutionContext.withActor(null, envelope.correlationId(), null);
        flowExecutor.executeFlow(trigger.target().flow(), key, envelope.payload(), ctx);
        return true;
    }

    private void recordDlq(MessageTriggerSpec trigger, EventEnvelope envelope, String idempotencyKey, String reason) {
        Runnable dlqAction = () -> {
            if (inboxStore != null) {
                inboxStore.markIfAbsent(trigger.id(), idempotencyKey);
            }
            if (trigger.deadLetterChannel() != null && outboxStore != null) {
                outboxStore.appendDeadLetter(trigger.deadLetterChannel(), envelope, reason);
            }
        };
        if (unitOfWork != null) {
            unitOfWork.execute(() -> {
                dlqAction.run();
                return null;
            });
        } else {
            dlqAction.run();
        }
    }

    private static String resolveIdempotencyKey(MessageTriggerSpec trigger, EventEnvelope envelope) {
        if ("eventId".equals(trigger.idempotentBy())) {
            return envelope.eventId();
        }
        Object fromPayload = FieldAccessor.readPath(envelope.payload(), trigger.idempotentBy());
        return fromPayload == null ? envelope.eventId() : fromPayload.toString();
    }
}
