package dev.portloom.testkit;

import dev.portloom.core.exception.OptimisticLockConflictException;
import dev.portloom.core.model.Versioned;
import dev.portloom.core.search.FilterExpression;
import dev.portloom.core.search.PaginationSlice;
import dev.portloom.core.search.SearchRequest;
import org.junit.jupiter.api.Test;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

class InMemoryStoresTest {

    record Note(UUID id, String title, int revision) {}

    @Test
    void documentStoreRunsUpcasterChainAndEnforcesCasOptimisticLocking() {
        Map<Integer, DocumentUpcaster> upcasters = Map.of(
                1, doc -> {
                    Map<String, Object> next = new LinkedHashMap<>(doc);
                    next.put("title", doc.get("legacyName"));
                    next.remove("legacyName");
                    return next;
                },
                2, doc -> {
                    Map<String, Object> next = new LinkedHashMap<>(doc);
                    next.put("revision", 2);
                    return next;
                });

        InMemoryDocumentStore store = new InMemoryDocumentStore("note", "id", Note.class, 3, upcasters);
        UUID id = UUID.randomUUID();
        store.seedRawDocument(id, 1, Map.of("id", id.toString(), "legacyName", "hello"));

        Versioned<Object> loaded = store.readVersioned(id).orElseThrow();
        Note note = (Note) loaded.value();
        assertEquals("hello", note.title());
        assertEquals(2, note.revision());
        assertEquals(0L, loaded.version());

        Versioned<Object> updated = store.updateVersioned(new Note(id, "updated", 3), 0L);
        assertEquals(1L, updated.version());
        assertThrows(OptimisticLockConflictException.class,
                () -> store.updateVersioned(new Note(id, "stale", 4), 0L));

        var search = store.search(new SearchRequest(
                FilterExpression.comparison("title", dev.portloom.core.search.FilterOperator.CONTAINS_IGNORE_CASE, "UPD"),
                PaginationSlice.firstPage(10),
                List.of()));
        assertEquals(1, search.totalElements());
    }
}
