package dev.portloom.spring;

import com.fasterxml.jackson.core.JsonProcessingException;
import dev.portloom.core.exception.DomainRuntimeException;
import dev.portloom.core.exception.DomainValidationException;
import dev.portloom.core.exception.InvalidStateDomainException;
import dev.portloom.core.exception.OptimisticLockConflictException;
import dev.portloom.core.exception.ResourceNotFoundException;
import dev.portloom.core.exception.TenantClaimRequiredException;
import dev.portloom.core.exception.UpstreamUnavailableException;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ProblemDetail;
import org.springframework.http.converter.HttpMessageNotReadableException;
import org.springframework.web.servlet.function.ServerResponse;

import java.net.URI;

/**
 * Translates semantic Portloom domain exceptions into RFC 9457 {@link ProblemDetail} HTTP responses.
 */
public final class PortloomProblemDetailsHandler {

    private static final Logger LOG = LoggerFactory.getLogger(PortloomProblemDetailsHandler.class);
    private static final String PROBLEM_BASE_URI = "https://portloom.dev/problems/";

    private PortloomProblemDetailsHandler() {}

    public static ProblemDetail toProblemDetail(Throwable ex) {
        if (ex instanceof PortloomAuthException authEx) {
            HttpStatus status = HttpStatus.resolve(authEx.httpStatus());
            return build(status == null ? HttpStatus.UNAUTHORIZED : status,
                    authEx.httpStatus() == 403 ? "Forbidden" : "Unauthorized",
                    authEx);
        }
        if (ex instanceof TenantClaimRequiredException tenantEx) {
            return build(HttpStatus.FORBIDDEN, "Tenant Claim Required", tenantEx);
        }
        if (ex instanceof PortloomPayloadTooLargeException tooLarge) {
            return build(HttpStatus.PAYLOAD_TOO_LARGE, "Payload Too Large", tooLarge);
        }
        if (ex instanceof ResourceNotFoundException notFound) {
            return build(HttpStatus.NOT_FOUND, "Resource Not Found", notFound);
        }
        if (ex instanceof DomainValidationException validation) {
            return build(HttpStatus.BAD_REQUEST, "Domain Validation Failed", validation);
        }
        if (ex instanceof JsonProcessingException || ex instanceof HttpMessageNotReadableException || ex instanceof IllegalArgumentException) {
            String msg = ex instanceof JsonProcessingException
                    ? "Malformed JSON request payload"
                    : (ex.getMessage() == null ? "Malformed request payload" : ex.getMessage());
            DomainValidationException wrapped = DomainValidationException.of("request", "payload", msg);
            return build(HttpStatus.BAD_REQUEST, "Domain Validation Failed", wrapped);
        }
        if (ex instanceof InvalidStateDomainException invalidState) {
            return build(HttpStatus.CONFLICT, "Invalid State Transition", invalidState);
        }
        if (ex instanceof OptimisticLockConflictException conflict) {
            return build(HttpStatus.CONFLICT, "Optimistic Lock Conflict", conflict);
        }
        if (ex instanceof UpstreamUnavailableException upstream) {
            return build(HttpStatus.SERVICE_UNAVAILABLE, "Upstream Unavailable", upstream);
        }
        if (ex instanceof DomainRuntimeException domain) {
            return build(HttpStatus.UNPROCESSABLE_ENTITY, "Domain Error", domain);
        }
        LOG.error("Unhandled internal exception in Portloom request handler", ex);
        ProblemDetail pd = ProblemDetail.forStatusAndDetail(
                HttpStatus.INTERNAL_SERVER_ERROR,
                "An unexpected internal error occurred.");
        pd.setTitle("Internal Server Error");
        pd.setType(URI.create(PROBLEM_BASE_URI + "internal-error"));
        pd.setProperty("errorCode", "INTERNAL_ERROR");
        return pd;
    }

    public static ServerResponse toResponse(Throwable ex) {
        ProblemDetail pd = toProblemDetail(ex);
        return ServerResponse.status(pd.getStatus())
                .contentType(MediaType.APPLICATION_PROBLEM_JSON)
                .body(pd);
    }

    private static ProblemDetail build(HttpStatus status, String title, DomainRuntimeException ex) {
        ProblemDetail pd = ProblemDetail.forStatusAndDetail(status, ex.getMessage());
        pd.setTitle(title);
        pd.setType(URI.create(PROBLEM_BASE_URI + ex.errorCode().toLowerCase().replace('_', '-')));
        pd.setProperty("errorCode", ex.errorCode());
        ex.metadata().forEach(pd::setProperty);
        return pd;
    }
}
