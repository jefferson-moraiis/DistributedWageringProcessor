export interface IntegrationEventProps<T> {
  eventId: string;
  aggregateId: string;
  /** End-to-end id of the request that caused the event. */
  requestId?: string | undefined;
  correlationId: string;
  causationId?: string | undefined;
  occurredAt: Date;
  data: T;
}

/** Per-event metadata supplied by the application layer. */
export interface EventContext {
  eventId: string;
  requestId?: string | undefined;
  correlationId: string;
  causationId?: string | undefined;
  occurredAt: Date;
}

export interface IntegrationEventEnvelope<T> {
  eventId: string;
  eventType: string;
  aggregateId: string;
  requestId?: string;
  correlationId: string;
  causationId?: string;
  occurredAt: string;
  version: number;
  data: T;
}

/**
 * Envelope for events leaving the service. `eventType` and `version` live on
 * the concrete subclass, never as loose strings at the call site. `data`
 * carries only JSON-stable values (decimal strings, ISO dates, null instead of
 * undefined) so the payload is versionable.
 */
export abstract class IntegrationEvent<T> {
  abstract readonly eventType: string;
  abstract readonly version: number;

  readonly eventId: string;
  readonly aggregateId: string;
  readonly requestId?: string | undefined;
  readonly correlationId: string;
  readonly causationId?: string | undefined;
  readonly occurredAt: Date;
  readonly data: Readonly<T>;

  protected constructor(props: IntegrationEventProps<T>) {
    this.eventId = props.eventId;
    this.aggregateId = props.aggregateId;
    this.requestId = props.requestId;
    this.correlationId = props.correlationId;
    this.causationId = props.causationId;
    this.occurredAt = props.occurredAt;
    this.data = Object.freeze({ ...props.data });
  }

  /** Serialized envelope stored in the outbox payload. */
  toJSON(): IntegrationEventEnvelope<T> {
    const envelope: IntegrationEventEnvelope<T> = {
      eventId: this.eventId,
      eventType: this.eventType,
      aggregateId: this.aggregateId,
      ...(this.requestId ? { requestId: this.requestId } : {}),
      correlationId: this.correlationId,
      occurredAt: this.occurredAt.toISOString(),
      version: this.version,
      data: this.data as T,
    };
    if (this.causationId) {
      envelope.causationId = this.causationId;
    }
    return envelope;
  }
}
