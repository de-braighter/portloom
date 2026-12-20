package dev.portloom.core.exception;

import java.util.Map;

/**
 * Thrown when security is enabled on a tenant-isolated slice and the authenticated actor
 * lacks a non-empty {@code tenantId} claim (translated to HTTP 403 {@code TENANT_CLAIM_REQUIRED}).
 */
public final class TenantClaimRequiredException extends DomainRuntimeException {

    public static final String ERROR_CODE = "TENANT_CLAIM_REQUIRED";

    public TenantClaimRequiredException(String sliceName) {
        super(
                ERROR_CODE,
                "Authenticated actor is missing required non-empty 'tenantId' claim for slice '" + sliceName + "'",
                Map.of("slice", sliceName));
    }
}
