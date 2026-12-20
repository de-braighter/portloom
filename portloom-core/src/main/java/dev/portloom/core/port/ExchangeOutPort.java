package dev.portloom.core.port;

/**
 * Generic outbound port for request/response exchanges against upstream services.
 */
@FunctionalInterface
public interface ExchangeOutPort<Req, Res> {
    Res exchange(Req request);
}
