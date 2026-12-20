package dev.portloom.core.exception;

import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Raised when a requested aggregate or referenced resource does not exist.
 */
public final class ResourceNotFoundException extends DomainRuntimeException {

    private final String resourceType;
    private final Object resourceId;

    public ResourceNotFoundException(String resourceType, Object resourceId) {
        super(
                "RESOURCE_NOT_FOUND",
                resourceType + " with id '" + resourceId + "' was not found",
                buildMetadata(resourceType, resourceId));
        this.resourceType = resourceType;
        this.resourceId = resourceId;
    }

    public String resourceType() {
        return resourceType;
    }

    public Object resourceId() {
        return resourceId;
    }

    private static Map<String, Object> buildMetadata(String resourceType, Object resourceId) {
        Map<String, Object> map = new LinkedHashMap<>();
        map.put("resourceType", resourceType);
        map.put("resourceId", resourceId == null ? "null" : resourceId.toString());
        return map;
    }
}
