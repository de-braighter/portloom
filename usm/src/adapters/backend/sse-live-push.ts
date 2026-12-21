import type { IncomingMessage, ServerResponse } from "node:http";
import { generateUuidV7 } from "./runtime-context.js";

export interface UsmLiveMutationEvent {
  readonly eventId: string;
  readonly moduleId: string;
  readonly bindingId: string;
  readonly modelId: string;
  readonly aggregateId: string;
  readonly version: number;
  readonly state?: string;
  readonly source: "http" | "timer" | "saga" | "replay" | "kafka";
  readonly timestamp: string;
}

export class UsmSseLivePushHub {
  private readonly clients = new Set<ServerResponse>();

  handleSseSubscribe(req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Content-Type-Options": "nosniff"
    });
    res.flushHeaders();
    res.write(": usm-sse-connected\n\n");

    this.clients.add(res);

    const cleanup = () => {
      this.clients.delete(res);
    };
    req.once("close", cleanup);
    res.once("close", cleanup);
    res.once("error", cleanup);
  }

  broadcastMutation(
    input: Omit<UsmLiveMutationEvent, "eventId" | "timestamp"> & {
      readonly eventId?: string;
      readonly timestamp?: string;
    }
  ): UsmLiveMutationEvent {
    const event: UsmLiveMutationEvent = {
      eventId: input.eventId ?? generateUuidV7(),
      moduleId: input.moduleId,
      bindingId: input.bindingId,
      modelId: input.modelId,
      aggregateId: input.aggregateId,
      version: input.version,
      ...(input.state !== undefined ? { state: input.state } : {}),
      source: input.source,
      timestamp: input.timestamp ?? new Date().toISOString()
    };

    if (this.clients.size === 0) {
      return event;
    }

    const frame = `id: ${event.eventId}\nevent: mutation\ndata: ${JSON.stringify(event)}\n\n`;
    for (const client of [...this.clients]) {
      if (client.writableEnded || client.destroyed) {
        this.clients.delete(client);
        continue;
      }
      try {
        client.write(frame);
      } catch {
        this.clients.delete(client);
      }
    }
    return event;
  }

  connectedClientCount(): number {
    return this.clients.size;
  }

  closeAll(): void {
    for (const client of [...this.clients]) {
      this.clients.delete(client);
      try {
        if (!client.writableEnded) {
          client.end();
        }
      } catch {
        // ignore socket close errors during shutdown
      }
    }
  }
}
