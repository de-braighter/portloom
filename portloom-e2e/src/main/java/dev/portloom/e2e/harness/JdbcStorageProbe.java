package dev.portloom.e2e.harness;

import com.fasterxml.jackson.databind.JsonNode;
import dev.portloom.e2e.model.E2eManifest.DbAssertionSpec;
import dev.portloom.spec.model.RelationalBindingSpec;
import dev.portloom.spec.model.RelationalChildTableSpec;
import dev.portloom.spec.model.RelationalColumnRuleSpec;
import dev.portloom.spec.model.SliceSpec;

import java.math.BigDecimal;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.ResultSetMetaData;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;

/**
 * External, runtime-independent JDBC probe ({@code --db-url}) verifying structural
 * {@code slice.binding.relational} invariants (root row, Value-Object flattened columns,
 * persisted internal {@code tenantId} without wire leak, 1:N child rows &amp; ordering,
 * optimistic-lock {@code version} progression and {@code commit: none} immutability)
 * plus opt-in {@link DbAssertionSpec} checks.
 */
public final class JdbcStorageProbe {

    private final String jdbcUrl;
    private final String username;
    private final String password;

    public JdbcStorageProbe(String jdbcUrl, String username, String password) {
        this.jdbcUrl = jdbcUrl;
        this.username = username;
        this.password = password;
    }

    public int countRows(String table, Map<String, Object> where) {
        List<Map<String, Object>> rows = queryRows(table, where, null);
        return rows.size();
    }

    public void assertRelationalAggregateInvariants(
            SliceSpec slice,
            Object aggregateId,
            String expectedState,
            Long expectedVersion,
            String expectedTenantId,
            Integer expectedChildCount) {
        if (!(slice.binding() instanceof RelationalBindingSpec rel)) {
            return;
        }
        String pkCol = resolveColumnName(rel, slice.key());
        List<Map<String, Object>> rows = queryRows(rel.table(), Map.of(pkCol, aggregateId), null);
        if (rows.size() != 1) {
            throw new AssertionError("Expected exactly 1 row in table '" + rel.table()
                    + "' for " + pkCol + "=" + aggregateId + ", found " + rows.size());
        }
        Map<String, Object> row = rows.getFirst();

        if (expectedState != null && slice.state() != null) {
            String stateCol = resolveColumnName(rel, slice.state().field());
            Object actualState = row.get(stateCol.toLowerCase(Locale.ROOT));
            assertValuesEqual(rel.table() + "." + stateCol, expectedState, actualState);
        }

        if (expectedVersion != null && rel.optimisticLockEnabled()) {
            String verCol = rel.optimisticLockColumn().toLowerCase(Locale.ROOT);
            Object actualVer = row.get(verCol);
            assertValuesEqual(rel.table() + "." + verCol, expectedVersion, actualVer);
        }

        if (expectedTenantId != null && slice.model().addFields().containsKey("tenantId")) {
            String tenantCol = resolveColumnName(rel, "tenantId").toLowerCase(Locale.ROOT);
            if (row.containsKey(tenantCol)) {
                assertValuesEqual(rel.table() + "." + tenantCol, expectedTenantId, row.get(tenantCol));
            }
        }

        // Verify all declared explicit column mappings exist on the table
        for (Map.Entry<String, RelationalColumnRuleSpec> colRule : rel.columns().entrySet()) {
            String colName = (colRule.getValue().column() != null && !colRule.getValue().column().isBlank())
                    ? colRule.getValue().column()
                    : toSnakeCase(colRule.getKey());
            if (!row.containsKey(colName.toLowerCase(Locale.ROOT))) {
                throw new AssertionError("Missing declared relational column '" + colName
                        + "' in table '" + rel.table() + "'");
            }
        }

        // Verify 1:N child tables & orderBy column integrity
        for (Map.Entry<String, RelationalChildTableSpec> childEntry : rel.children().entrySet()) {
            RelationalChildTableSpec child = childEntry.getValue();
            List<Map<String, Object>> childRows = queryRows(
                    child.table(),
                    Map.of(child.foreignKey(), aggregateId),
                    child.orderBy());
            if (expectedChildCount != null && rel.children().size() == 1 && childRows.size() != expectedChildCount) {
                throw new AssertionError("Expected " + expectedChildCount + " child row(s) in '"
                        + child.table() + "' for " + child.foreignKey() + "=" + aggregateId
                        + ", found " + childRows.size());
            }
            if (child.orderBy() != null && childRows.size() > 1) {
                String orderCol = toSnakeCase(child.orderBy()).toLowerCase(Locale.ROOT);
                BigDecimal prev = null;
                for (Map<String, Object> cr : childRows) {
                    Object ordVal = cr.get(orderCol);
                    if (ordVal != null) {
                        BigDecimal curr = new BigDecimal(ordVal.toString());
                        if (prev != null && curr.compareTo(prev) < 0) {
                            throw new AssertionError("Child rows in '" + child.table()
                                    + "' violated orderBy '" + child.orderBy() + "'");
                        }
                        prev = curr;
                    }
                }
            }
        }
    }

    public void assertNoOrphanRowsAfterRollback(SliceSpec slice, int expectedRootCount) {
        if (!(slice.binding() instanceof RelationalBindingSpec rel)) {
            return;
        }
        int actualRoots = queryRows(rel.table(), Map.of(), null).size();
        if (actualRoots != expectedRootCount) {
            throw new AssertionError("Rollback invariant violated on '" + rel.table()
                    + "': expected " + expectedRootCount + " row(s), found " + actualRoots);
        }
        if (expectedRootCount == 0) {
            for (RelationalChildTableSpec child : rel.children().values()) {
                int childCount = queryRows(child.table(), Map.of(), null).size();
                if (childCount != 0) {
                    throw new AssertionError("Orphan child rows found in '" + child.table()
                            + "' after failed creation/rollback: " + childCount);
                }
            }
        }
    }

    public void evaluateAssertion(DbAssertionSpec assertion, Map<String, String> variables) {
        if (assertion.table() == null || assertion.table().isBlank()) {
            return;
        }
        Map<String, Object> resolvedWhere = new LinkedHashMap<>();
        assertion.where().forEach((k, v) -> resolvedWhere.put(k, substituteVar(v, variables)));

        List<Map<String, Object>> rows = queryRows(assertion.table(), resolvedWhere, null);
        if (assertion.count() != null && rows.size() != assertion.count()) {
            throw new AssertionError("DB assertion failed on table '" + assertion.table()
                    + "': expected count=" + assertion.count() + ", actual=" + rows.size());
        }
        if (!assertion.expect().isEmpty()) {
            if (rows.isEmpty()) {
                throw new AssertionError("DB assertion failed on table '" + assertion.table()
                        + "': expected matching row for " + resolvedWhere + ", but found 0 rows");
            }
            Map<String, Object> first = rows.getFirst();
            for (Map.Entry<String, Object> exp : assertion.expect().entrySet()) {
                String colKey = exp.getKey().toLowerCase(Locale.ROOT);
                if (!first.containsKey(colKey)) {
                    throw new AssertionError("Column '" + exp.getKey() + "' not found in table '"
                            + assertion.table() + "'");
                }
                Object expectedVal = substituteVar(exp.getValue(), variables);
                assertValuesEqual(assertion.table() + "." + exp.getKey(), expectedVal, first.get(colKey));
            }
        }
    }

    public void seedRecords(String table, List<JsonNode> records) {
        if (table == null || table.isBlank() || records == null || records.isEmpty()) {
            return;
        }
        try (Connection conn = openConnection()) {
            for (JsonNode rec : records) {
                if (!rec.isObject()) {
                    continue;
                }
                List<String> cols = new ArrayList<>();
                List<Object> vals = new ArrayList<>();
                rec.fields().forEachRemaining(e -> {
                    cols.add(e.getKey());
                    vals.add(jsonScalarToSqlParam(e.getValue()));
                });
                String placeholders = String.join(", ", cols.stream().map(c -> "?").toList());
                String sql = "INSERT INTO " + sanitizeIdentifier(table)
                        + " (" + String.join(", ", cols.stream().map(JdbcStorageProbe::sanitizeIdentifier).toList())
                        + ") VALUES (" + placeholders + ")";
                try (PreparedStatement ps = conn.prepareStatement(sql)) {
                    for (int i = 0; i < vals.size(); i++) {
                        ps.setObject(i + 1, vals.get(i));
                    }
                    ps.executeUpdate();
                }
            }
        } catch (SQLException ex) {
            throw new IllegalStateException("Failed to seed table '" + table + "'", ex);
        }
    }

    private List<Map<String, Object>> queryRows(String table, Map<String, Object> where, String orderBy) {
        StringBuilder sql = new StringBuilder("SELECT * FROM ").append(sanitizeIdentifier(table));
        List<Object> params = new ArrayList<>();
        if (where != null && !where.isEmpty()) {
            List<String> clauses = new ArrayList<>();
            for (Map.Entry<String, Object> entry : where.entrySet()) {
                clauses.add(sanitizeIdentifier(entry.getKey()) + " = ?");
                params.add(coerceSqlBindParam(entry.getValue()));
            }
            sql.append(" WHERE ").append(String.join(" AND ", clauses));
        }
        if (orderBy != null && !orderBy.isBlank()) {
            sql.append(" ORDER BY ").append(sanitizeIdentifier(toSnakeCase(orderBy))).append(" ASC");
        }

        try (Connection conn = openConnection();
             PreparedStatement ps = conn.prepareStatement(sql.toString())) {
            for (int i = 0; i < params.size(); i++) {
                ps.setObject(i + 1, params.get(i));
            }
            try (ResultSet rs = ps.executeQuery()) {
                ResultSetMetaData meta = rs.getMetaData();
                int colCount = meta.getColumnCount();
                List<Map<String, Object>> out = new ArrayList<>();
                while (rs.next()) {
                    Map<String, Object> row = new LinkedHashMap<>();
                    for (int c = 1; c <= colCount; c++) {
                        String colName = meta.getColumnLabel(c).toLowerCase(Locale.ROOT);
                        row.put(colName, rs.getObject(c));
                    }
                    out.add(row);
                }
                return out;
            }
        } catch (SQLException ex) {
            throw new IllegalStateException("JDBC storage probe failed on SQL [" + sql + "]: " + ex.getMessage(), ex);
        }
    }

    private Connection openConnection() throws SQLException {
        if (username != null && !username.isEmpty()) {
            return DriverManager.getConnection(jdbcUrl, username, password == null ? "" : password);
        }
        return DriverManager.getConnection(jdbcUrl);
    }

    private static void assertValuesEqual(String label, Object expected, Object actual) {
        if (expected == null && actual == null) {
            return;
        }
        if (expected == null || actual == null) {
            throw new AssertionError("Mismatch on " + label + ": expected=" + expected + ", actual=" + actual);
        }
        String expStr = expected.toString();
        String actStr = actual.toString();
        try {
            BigDecimal expNum = new BigDecimal(expStr);
            BigDecimal actNum = new BigDecimal(actStr);
            if (expNum.compareTo(actNum) == 0) {
                return;
            }
        } catch (NumberFormatException ignored) {
            // Compare as string/UUID below
        }
        if (!expStr.equalsIgnoreCase(actStr)) {
            throw new AssertionError("Mismatch on " + label + ": expected='" + expStr + "', actual='" + actStr + "'");
        }
    }

    private static Object substituteVar(Object raw, Map<String, String> vars) {
        if (raw instanceof String s && s.startsWith("$")) {
            String resolved = vars.get(s.substring(1));
            if (resolved != null) {
                return resolved;
            }
        }
        return raw;
    }

    private static Object coerceSqlBindParam(Object raw) {
        if (raw instanceof String s) {
            try {
                return UUID.fromString(s);
            } catch (IllegalArgumentException ignored) {
                return s;
            }
        }
        return raw;
    }

    private static Object jsonScalarToSqlParam(JsonNode node) {
        if (node == null || node.isNull()) {
            return null;
        }
        if (node.isBoolean()) {
            return node.asBoolean();
        }
        if (node.isIntegralNumber()) {
            return node.longValue();
        }
        if (node.isNumber()) {
            return node.decimalValue();
        }
        return coerceSqlBindParam(node.asText());
    }

    private static String resolveColumnName(RelationalBindingSpec rel, String fieldPath) {
        RelationalColumnRuleSpec rule = rel.columns().get(fieldPath);
        if (rule != null && rule.column() != null && !rule.column().isBlank()) {
            return rule.column();
        }
        return toSnakeCase(fieldPath);
    }

    private static String toSnakeCase(String path) {
        String normalized = path.replace('.', '_');
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < normalized.length(); i++) {
            char ch = normalized.charAt(i);
            if (Character.isUpperCase(ch) && i > 0 && normalized.charAt(i - 1) != '_') {
                sb.append('_');
            }
            sb.append(Character.toLowerCase(ch));
        }
        return sb.toString();
    }

    private static String sanitizeIdentifier(String id) {
        if (!id.matches("^[a-zA-Z_][a-zA-Z0-9_]*$")) {
            throw new IllegalArgumentException("Unsafe SQL identifier: " + id);
        }
        return id;
    }
}
