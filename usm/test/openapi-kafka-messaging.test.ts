import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import {
  GenericOpenApiKafkaConsumerAdapter,
  GenericOpenApiKafkaOutboxProducerAdapter,
  GenericSqliteJsonStoreAdapter,
  InMemoryKafkaBroker,
  MapExtensionAdapter,
  NodeBackendContextAdapter,
  SkeletonCompileError,
  SkeletonMachine,
  SqliteBackendLifecycleEffectAdapter,
  SqliteUnitOfWorkAdapter,
  TransactionalOutboxEffectAdapter,
  UsmEventAndTimerOrchestrator,
  UsmObservabilityHub,
  UsmSseLivePushHub,
  compileFromMemory,
  generateSchemaDdl,
  type JsonObj
} from "../src/index.js";

/**
 * Shared OpenAPI 3.1 Message Contract (demonstrating BOTH `#/components/schemas/...`
 * AND OpenAPI 3.1 `webhooks` as asynchronous Kafka Message contracts!).
 */
const LOGISTICS_STREAM_OPENAPI: JsonObj = {
  openapi: "3.1.0",
  info: {
    title: "Logistics Kafka OpenAPI Message Contracts",
    version: "1.0.0"
  },
  paths: {
    "/orders": {
      post: {
        operationId: "createOrder",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["customerId", "totalAmount"],
                properties: {
                  id: { type: "string" },
                  customerId: { type: "string", minLength: 1 },
                  totalAmount: { type: "number", minimum: 1 },
                  internalNote: { type: "string" }
                }
              }
            }
          }
        },
        responses: {
          "201": {
            description: "Created",
            content: { "application/json": { schema: { type: "object" } } }
          }
        }
      }
    }
  },
  webhooks: {
    shipmentDispatchedWebhook: {
      post: {
        operationId: "onShipmentDispatched",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/ShipmentDispatchedMessage" }
            }
          }
        },
        responses: {
          "200": { description: "Consumed" }
        }
      }
    }
  },
  components: {
    schemas: {
      OrderSubmittedMessage: {
        type: "object",
        required: ["orderId", "buyerCustomerId", "totalAmount", "eventVersion"],
        properties: {
          orderId: { type: "string", minLength: 1 },
          buyerCustomerId: { type: "string", minLength: 1 },
          totalAmount: { type: "number", minimum: 0 },
          eventVersion: { type: "string", enum: ["1.0"] }
        }
      },
      ShipmentDispatchedMessage: {
        type: "object",
        required: ["shipmentId", "orderId", "carrierTrackNo"],
        properties: {
          shipmentId: { type: "string", minLength: 1 },
          orderId: { type: "string", minLength: 1 },
          carrierTrackNo: { type: "string", pattern: "^TRK-[0-9]{4}$" }
        }
      }
    }
  }
};

describe("OpenAPI Message Contracts & Generic Kafka In/Out Adapters", () => {
  describe("1. Compile-Time OpenAPI Message Contract Proofs (Inbound & Outbound)", () => {
    it("rejects outbound outboxEvents when required OpenAPI Message schema fields are not mapped", () => {
      const brokenProducerDoc: JsonObj = {
        usmVersion: "1.0",
        kind: "BackendModule",
        module: "broken-order-producer",
        contracts: { streamApi: { openapi: "./logistics-stream.openapi.yaml" } },
        domain: {
          aggregates: {
            Order: {
              schema: {
                properties: {
                  id: { type: "string" },
                  customerId: { type: "string" },
                  totalAmount: { type: "number" },
                  status: { type: "string" }
                }
              },
              commands: {
                CreateOrder: { $fromOperation: "streamApi.createOrder" }
              },
              stateMachine: {
                stateField: "status",
                initial: "SUBMITTED",
                createCommand: {
                  command: "CreateOrder",
                  emitEvent: "OrderSubmitted"
                },
                states: { SUBMITTED: { final: true } }
              }
            }
          }
        },
        outbound: {
          outboxEvents: {
            OrderSubmitted: {
              topic: "tapas.orders.submitted.v1",
              $fromSchema: "streamApi#/components/schemas/OrderSubmittedMessage",
              // Missing rename id -> orderId, customerId -> buyerCustomerId, and constant eventVersion!
              delta: {}
            }
          }
        }
      };

      assert.throws(
        () =>
          compileFromMemory({
            moduleDoc: brokenProducerDoc,
            contracts: { streamApi: LOGISTICS_STREAM_OPENAPI }
          }),
        (err: unknown) =>
          err instanceof SkeletonCompileError &&
          err.code === "PORT_CONTRACT_MISMATCH" &&
          err.message.includes("Outbound OpenAPI message 'OrderSubmitted' requires field 'orderId'")
      );
    });

    it("rejects inbound messageBindings when targetIdFrom or required command fields are missing from the OpenAPI Message schema", () => {
      const baseConsumerDoc = (messageBindingOverride: JsonObj): JsonObj => ({
        usmVersion: "1.0",
        kind: "BackendModule",
        module: "broken-order-consumer",
        contracts: { streamApi: { openapi: "./logistics-stream.openapi.yaml" } },
        domain: {
          aggregates: {
            Order: {
              schema: {
                properties: {
                  id: { type: "string" },
                  trackingCode: { type: "string" },
                  status: { type: "string" }
                }
              },
              commands: {
                MarkShipped: {
                  schema: {
                    required: ["trackingCode"],
                    properties: {
                      trackingCode: { type: "string" }
                    }
                  }
                }
              },
              stateMachine: {
                stateField: "status",
                initial: "SUBMITTED",
                states: {
                  SUBMITTED: {
                    on: {
                      MARK_SHIPPED: {
                        command: "MarkShipped",
                        target: "SHIPPED"
                      }
                    }
                  },
                  SHIPPED: { final: true }
                }
              }
            }
          }
        },
        inbound: {
          messageBindings: {
            onShipmentDispatched: {
              topic: "tapas.shipments.dispatched.v1",
              $fromOperation: "streamApi.onShipmentDispatched",
              aggregate: "Order",
              kind: "transition",
              transitionIntent: "MARK_SHIPPED",
              ...messageBindingOverride
            }
          }
        }
      });

      // 1. Invalid targetIdFrom path not present on ShipmentDispatchedMessage
      assert.throws(
        () =>
          compileFromMemory({
            moduleDoc: baseConsumerDoc({
              targetIdFrom: "unknownCorrelationField",
              requestDelta: { rename: { carrierTrackNo: "trackingCode" } }
            }),
            contracts: { streamApi: LOGISTICS_STREAM_OPENAPI }
          }),
        (err: unknown) =>
          err instanceof SkeletonCompileError &&
          err.code === "UNKNOWN_VAR_PATH" &&
          err.message.includes("targetIdFrom 'unknownCorrelationField' does not exist")
      );

      // 2. Missing rename carrierTrackNo -> trackingCode for required MarkShipped command field
      assert.throws(
        () =>
          compileFromMemory({
            moduleDoc: baseConsumerDoc({
              targetIdFrom: "orderId",
              requestDelta: {}
            }),
            contracts: { streamApi: LOGISTICS_STREAM_OPENAPI }
          }),
        (err: unknown) =>
          err instanceof SkeletonCompileError &&
          err.code === "PORT_CONTRACT_MISMATCH" &&
          err.message.includes("does not supply required command field 'trackingCode'")
      );
    });
  });

  describe("2. End-to-End Kafka Choreography, Partition Ordering, W3C Trace & Poison-Pill DLT", () => {
    it("streams OpenAPI-validated Kafka messages out and in across services with 1:1+Delta, key partitioning, dedup, DLT quarantine, and DLQ replay", async () => {
      const orderModuleDoc: JsonObj = {
        usmVersion: "1.0",
        kind: "BackendModule",
        module: "order-service",
        contracts: { streamApi: { openapi: "./logistics-stream.openapi.yaml" } },
        domain: {
          aggregates: {
            Order: {
              schema: {
                properties: {
                  id: { type: "string" },
                  customerId: { type: "string" },
                  totalAmount: { type: "number" },
                  internalNote: { type: "string" },
                  trackingCode: { type: "string" },
                  status: { type: "string", enum: ["SUBMITTED", "SHIPPED"] }
                }
              },
              commands: {
                CreateOrder: { $fromOperation: "streamApi.createOrder" },
                MarkShipped: {
                  schema: {
                    required: ["trackingCode"],
                    properties: { trackingCode: { type: "string" } }
                  }
                }
              },
              stateMachine: {
                stateField: "status",
                initial: "SUBMITTED",
                createCommand: {
                  command: "CreateOrder",
                  emitEvent: "OrderSubmitted"
                },
                states: {
                  SUBMITTED: {
                    on: {
                      RESEND_EVENT: {
                        target: "SUBMITTED",
                        emitEvent: "OrderSubmitted"
                      },
                      MARK_SHIPPED: {
                        command: "MarkShipped",
                        target: "SHIPPED"
                      }
                    }
                  },
                  SHIPPED: { final: true }
                }
              }
            }
          }
        },
        inbound: {
          openapiBindings: {
            "streamApi.createOrder": { aggregate: "Order", kind: "create" }
          },
          messageBindings: {
            onShipmentDispatched: {
              topic: "tapas.shipments.dispatched.v1",
              consumerGroup: "order-service-cg",
              $fromOperation: "streamApi.onShipmentDispatched",
              aggregate: "Order",
              kind: "transition",
              transitionIntent: "MARK_SHIPPED",
              targetIdFrom: "$key", // Resolve target Order directly from Kafka Record Key!
              requestDelta: {
                rename: { carrierTrackNo: "trackingCode" }
              }
            }
          }
        },
        outbound: {
          persistence: {
            Order: {
              table: "orders",
              idStrategy: "assigned",
              camelToSnake: true,
              optimisticLockColumn: "version"
            }
          },
          outboxEvents: {
            OrderSubmitted: {
              topic: "tapas.orders.submitted.v1",
              $fromSchema: "streamApi#/components/schemas/OrderSubmittedMessage",
              keyFrom: "orderId",
              headers: {
                "ce-specversion": "1.0",
                "ce-type": "ch.post.tapas.orders.submitted.v1"
              },
              delta: {
                rename: {
                  id: "orderId",
                  customerId: "buyerCustomerId"
                },
                constants: {
                  eventVersion: "1.0"
                }
              }
            }
          }
        }
      };

      const shipmentModuleDoc: JsonObj = {
        usmVersion: "1.0",
        kind: "BackendModule",
        module: "shipment-service",
        contracts: { streamApi: { openapi: "./logistics-stream.openapi.yaml" } },
        domain: {
          aggregates: {
            Shipment: {
              schema: {
                properties: {
                  id: { type: "string" },
                  orderId: { type: "string" },
                  buyerId: { type: "string" },
                  carrierTrackNo: { type: "string" },
                  status: { type: "string", enum: ["DISPATCHED"] }
                }
              },
              commands: {
                CreateShipmentFromOrder: {
                  schema: {
                    required: ["orderId", "buyerId"],
                    properties: {
                      orderId: { type: "string" },
                      buyerId: { type: "string" }
                    }
                  }
                }
              },
              stateMachine: {
                stateField: "status",
                initial: "DISPATCHED",
                createCommand: {
                  command: "CreateShipmentFromOrder",
                  computed: {
                    carrierTrackNo: "TRK-4200"
                  },
                  emitEvent: "ShipmentDispatched"
                },
                states: {
                  DISPATCHED: { final: true }
                }
              }
            }
          }
        },
        inbound: {
          messageBindings: {
            onOrderSubmitted: {
              topic: "tapas.orders.submitted.v1",
              consumerGroup: "shipment-service-cg",
              $fromSchema: "streamApi#/components/schemas/OrderSubmittedMessage",
              aggregate: "Shipment",
              kind: "create",
              requestDelta: {
                rename: {
                  buyerCustomerId: "buyerId"
                }
              }
            }
          }
        },
        outbound: {
          persistence: {
            Shipment: {
              table: "shipments",
              camelToSnake: true,
              optimisticLockColumn: "version"
            }
          },
          outboxEvents: {
            ShipmentDispatched: {
              topic: "tapas.shipments.dispatched.v1",
              $fromOperation: "streamApi.onShipmentDispatched",
              keyFrom: "orderId", // Partition by orderId so OrderService can correlate via $key!
              delta: {
                rename: {
                  id: "shipmentId"
                }
              }
            }
          }
        }
      };

      const orderSkeleton = compileFromMemory({
        moduleDoc: orderModuleDoc,
        contracts: { streamApi: LOGISTICS_STREAM_OPENAPI }
      });
      // Programmatic binding for RESEND_EVENT to test multi-version partition ordering
      (orderSkeleton.bindings as Record<string, unknown>)["cmd.resend"] = {
        bindingId: "cmd.resend",
        machineId: "Order",
        modelId: "Order",
        kind: "transition",
        transitionIntent: "RESEND_EVENT",
        requestDelta: {
          targetWhitelist: [],
          renames: {},
          defaults: {},
          constants: {},
          enumMaps: {}
        },
        responseDelta: {
          targetWhitelist: ["id", "status"],
          renames: {},
          defaults: {},
          constants: {},
          enumMaps: {}
        }
      };

      const shipmentSkeleton = compileFromMemory({
        moduleDoc: shipmentModuleDoc,
        contracts: { streamApi: LOGISTICS_STREAM_OPENAPI }
      });

      const db = new DatabaseSync(":memory:");
      for (const ddl of generateSchemaDdl(orderSkeleton)) db.exec(ddl);
      for (const ddl of generateSchemaDdl(shipmentSkeleton)) db.exec(ddl);

      const broker = new InMemoryKafkaBroker(4);
      const observability = new UsmObservabilityHub();
      const sseHub = new UsmSseLivePushHub();
      const capturedSseSources: string[] = [];
      const origBroadcast = sseHub.broadcastMutation.bind(sseHub);
      sseHub.broadcastMutation = (ev) => {
        capturedSseSources.push(`${ev.source}:${ev.moduleId}:${ev.state ?? ""}`);
        return origBroadcast(ev);
      };

      const uow = new SqliteUnitOfWorkAdapter(db);
      const outbox = new TransactionalOutboxEffectAdapter(db);
      const lifecycle = new SqliteBackendLifecycleEffectAdapter(db, outbox);

      const orderCtx = new NodeBackendContextAdapter({
        subject: "clara",
        roles: ["ORDER_USER"],
        claims: {}
      });
      const orderStore = new GenericSqliteJsonStoreAdapter(db, orderSkeleton);
      const orderMachine = new SkeletonMachine(orderSkeleton, {
        store: orderStore,
        uow,
        effects: lifecycle,
        context: orderCtx,
        extensions: new MapExtensionAdapter()
      });

      const shipmentCtx = new NodeBackendContextAdapter();
      const shipmentStore = new GenericSqliteJsonStoreAdapter(db, shipmentSkeleton);
      const shipmentMachine = new SkeletonMachine(shipmentSkeleton, {
        store: shipmentStore,
        uow,
        effects: lifecycle,
        context: shipmentCtx,
        extensions: new MapExtensionAdapter()
      });

      const orderKafkaProducer = new GenericOpenApiKafkaOutboxProducerAdapter(
        db,
        orderSkeleton,
        broker,
        { observability }
      );
      const shipmentKafkaProducer = new GenericOpenApiKafkaOutboxProducerAdapter(
        db,
        shipmentSkeleton,
        broker,
        { observability }
      );

      const shipmentKafkaConsumer = new GenericOpenApiKafkaConsumerAdapter(
        shipmentMachine,
        db,
        shipmentCtx,
        {
          dltProducer: broker,
          observability,
          sseHub,
          maxAttempts: 2,
          retryBaseDelayMs: 5
        }
      );
      const orderKafkaConsumer = new GenericOpenApiKafkaConsumerAdapter(
        orderMachine,
        db,
        orderCtx,
        {
          dltProducer: broker,
          observability,
          sseHub,
          maxAttempts: 2,
          retryBaseDelayMs: 5
        }
      );

      await shipmentKafkaConsumer.start(broker);
      await orderKafkaConsumer.start(broker);

      try {
        // Step A: Create Order ORD-100 under a known W3C traceId -> writes projected OpenAPI Message into usm_outbox
        const rootTrace = {
          traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
          spanId: "00f067aa0ba902b7",
          traceFlags: "01"
        };

        await observability.runWithTrace(rootTrace, async () => {
          const created = await orderMachine.dispatch({
            bindingId: "streamApi.createOrder",
            payload: {
              id: "ORD-100",
              customerId: "CUST-SWISS-1",
              totalAmount: 1250,
              internalNote: "CONFIDENTIAL_DO_NOT_LEAK_TO_KAFKA"
            }
          });
          assert.equal(created.ok, true);

          // Step B: Drain OrderService Outbox -> Kafka Topic `tapas.orders.submitted.v1`
          // Live ShipmentConsumer automatically consumes it and writes ShipmentDispatched into Outbox!
          const pub1 = await orderKafkaProducer.publishPendingOutbox();
          assert.equal(pub1, 1);
        });

        // Verify wire message on `tapas.orders.submitted.v1` strictly matches OpenAPI schema (no internalNote leak!)
        const orderTopicRecords = broker.readTopic("tapas.orders.submitted.v1");
        assert.equal(orderTopicRecords.length, 1);
        const wireOrderMsg = JSON.parse(orderTopicRecords[0]!.value) as JsonObj;
        assert.deepEqual(wireOrderMsg, {
          orderId: "ORD-100",
          buyerCustomerId: "CUST-SWISS-1",
          totalAmount: 1250,
          eventVersion: "1.0"
        });
        assert.equal(Object.hasOwn(wireOrderMsg, "internalNote"), false);
        assert.equal(orderTopicRecords[0]!.key, "ORD-100");
        assert.equal(
          orderTopicRecords[0]!.headers["ce-type"],
          "ch.post.tapas.orders.submitted.v1"
        );
        assert.equal(
          orderTopicRecords[0]!.headers["traceparent"]?.includes(rootTrace.traceId),
          true
        );

        // Step C: Drain ShipmentService Outbox -> Kafka Topic `tapas.shipments.dispatched.v1`
        // Live OrderConsumer correlates via `$key === "ORD-100"` and transitions ORD-100 to SHIPPED!
        const pub2 = await shipmentKafkaProducer.publishPendingOutbox();
        assert.equal(pub2, 1);

        const updatedOrder = await orderStore.load("Order", "ORD-100");
        assert.ok(updatedOrder);
        assert.equal(updatedOrder.data["status"], "SHIPPED");
        assert.equal(updatedOrder.data["trackingCode"], "TRK-4200");
        assert.equal(updatedOrder.version, 2);

        // SSE live-push captured both Kafka-driven domain state changes!
        assert.equal(capturedSseSources.includes("kafka:shipment-service:DISPATCHED"), true);
        assert.equal(capturedSseSources.includes("kafka:order-service:SHIPPED"), true);

        // Step D: Partition-Key Ordering Guarantee — 3 events for ORD-200 land in the exact same partition!
        await orderMachine.dispatch({
          bindingId: "streamApi.createOrder",
          payload: { id: "ORD-200", customerId: "CUST-2", totalAmount: 80 }
        });
        await orderMachine.dispatch({ bindingId: "cmd.resend", targetId: "ORD-200", payload: {} });
        await orderMachine.dispatch({ bindingId: "cmd.resend", targetId: "ORD-200", payload: {} });
        await orderKafkaProducer.publishPendingOutbox();

        const ord200Records = broker
          .readTopic("tapas.orders.submitted.v1")
          .filter((r) => r.key === "ORD-200");
        assert.equal(ord200Records.length, 3);
        const usedPartitions = new Set(ord200Records.map((r) => r.partition));
        assert.equal(usedPartitions.size, 1);

        // Step E: At-Least-Once Duplicate Redelivery is skipped cleanly (Effectively-Once)
        const dispatchedRec = broker.readTopic("tapas.shipments.dispatched.v1")[0]!;
        const dupOutcome = await orderKafkaConsumer.processRecord(dispatchedRec);
        assert.equal(dupOutcome[0]?.status, "DUPLICATE_SKIPPED");

        // Step F: Poison-Pill Quarantine to `.DLT` WITHOUT blocking subsequent valid messages on the same partition!
        await orderMachine.dispatch({
          bindingId: "streamApi.createOrder",
          payload: { id: "ORD-300", customerId: "CUST-3", totalAmount: 300 }
        });

        await broker.sendBatch([
          // Poison 1: Corrupt non-JSON
          {
            topic: "tapas.shipments.dispatched.v1",
            key: "ORD-300",
            value: "{corrupt-json",
            headers: { "message-id": "poison-json-1" }
          },
          // Poison 2: Violates OpenAPI ShipmentDispatchedMessage regex pattern (^TRK-[0-9]{4}$)
          {
            topic: "tapas.shipments.dispatched.v1",
            key: "ORD-300",
            value: JSON.stringify({
              shipmentId: "SHP-BAD",
              orderId: "ORD-300",
              carrierTrackNo: "INVALID_FORMAT"
            }),
            headers: { "message-id": "poison-schema-2" }
          },
          // Valid message right behind the two poison pills on the exact same key/partition!
          {
            topic: "tapas.shipments.dispatched.v1",
            key: "ORD-300",
            value: JSON.stringify({
              shipmentId: "SHP-GOOD-300",
              orderId: "ORD-300",
              carrierTrackNo: "TRK-9300"
            }),
            headers: { "message-id": "valid-msg-3" }
          }
        ]);

        // ORD-300 transitioned to SHIPPED despite 2 preceding poison pills on its partition!
        const ord300 = await orderStore.load("Order", "ORD-300");
        assert.ok(ord300);
        assert.equal(ord300.data["status"], "SHIPPED");
        assert.equal(ord300.data["trackingCode"], "TRK-9300");

        const dltRecords = broker.readTopic("tapas.shipments.dispatched.v1.DLT");
        assert.equal(dltRecords.length, 2);
        assert.equal(dltRecords[0]!.headers["x-dlt-error-code"], "INVALID_KAFKA_JSON");
        assert.equal(
          dltRecords[1]!.headers["x-dlt-error-code"],
          "OPENAPI_MESSAGE_VALIDATION_FAILED"
        );

        // Step G: Domain out-of-order Kafka message (ORD-404 doesn't exist yet) -> retries -> DLQ -> replayDeadLetter once ORD-404 arrives!
        await broker.sendBatch([
          {
            topic: "tapas.shipments.dispatched.v1",
            key: "ORD-404",
            value: JSON.stringify({
              shipmentId: "SHP-EARLY-404",
              orderId: "ORD-404",
              carrierTrackNo: "TRK-0404"
            }),
            headers: { "message-id": "early-msg-404" }
          }
        ]);

        const orchestrator = new UsmEventAndTimerOrchestrator(db, { sseHub });
        orchestrator.registerModule({
          machine: orderMachine,
          runAsSystemPrincipal: (p, fn) => orderCtx.runWithPrincipal(p, fn)
        });

        const kafkaDlqs = orchestrator
          .listDeadLetters()
          .filter((d) => d.sourceKind === "kafka" && d.targetId === "ORD-404");
        assert.equal(kafkaDlqs.length, 1);
        assert.equal(kafkaDlqs[0]!.errorCode, "NOT_FOUND");
        assert.equal(kafkaDlqs[0]!.attempts, 2);

        // Late order ORD-404 arrives -> replayDeadLetter heals the out-of-order Kafka delivery!
        await orderMachine.dispatch({
          bindingId: "streamApi.createOrder",
          payload: { id: "ORD-404", customerId: "CUST-LATE", totalAmount: 404 }
        });

        const replayRes = await orchestrator.replayDeadLetter(kafkaDlqs[0]!.id);
        assert.equal(replayRes.ok, true);
        const ord404 = await orderStore.load("Order", "ORD-404");
        assert.equal(ord404?.data["status"], "SHIPPED");
        assert.equal(ord404?.data["trackingCode"], "TRK-0404");
      } finally {
        await shipmentKafkaConsumer.stop();
        await orderKafkaConsumer.stop();
        db.close();
      }
    });
  });
});
