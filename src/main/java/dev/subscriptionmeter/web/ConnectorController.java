package dev.subscriptionmeter.web;

import dev.subscriptionmeter.administration.AdminActionAudit;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotNull;
import java.io.IOException;
import java.util.*;
import org.springframework.core.io.ClassPathResource;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

@RestController
public class ConnectorController {
    private final List<ObjectNode> catalog;
    private final JdbcTemplate jdbc;
    private final AdminActionAudit audit;

    public ConnectorController(JdbcTemplate jdbc, AdminActionAudit audit) throws IOException {
        this.jdbc = jdbc;
        this.audit = audit;
        try (var input = new ClassPathResource("connectors.json").getInputStream()) {
            catalog = List.of(JsonMapper.builder().build().readValue(input, ObjectNode[].class));
        }
    }

    private Set<String> disabled() {
        return new HashSet<>(jdbc.queryForList("SELECT id FROM connector_settings WHERE NOT enabled", String.class));
    }

    @GetMapping("/portal/api/connectors")
    public List<ObjectNode> available() {
        var disabled = disabled();
        return catalog.stream().filter(entry -> !disabled.contains(entry.get("id").asString())).toList();
    }

    @GetMapping("/admin/api/connectors")
    public List<ObjectNode> settings() {
        var disabled = disabled();
        return catalog.stream().map(entry -> entry.deepCopy()
                .put("enabled", !disabled.contains(entry.get("id").asString()))).toList();
    }

    public record Setting(@NotNull Boolean enabled) {}

    @Transactional
    @PutMapping("/admin/api/connectors/{id}")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void update(@PathVariable String id, @Valid @RequestBody Setting setting, HttpServletRequest request) {
        if (catalog.stream().noneMatch(entry -> id.equals(entry.get("id").asString()))) {
            throw new ResponseStatusException(HttpStatus.NOT_FOUND);
        }
        String actor = audit.actor(request);
        // Untargeted ON CONFLICT is supported by both PostgreSQL and H2 in PostgreSQL mode.
        if (jdbc.update("INSERT INTO connector_settings(id, enabled, updated_by) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
                id, setting.enabled(), actor) == 0) {
            jdbc.update("UPDATE connector_settings SET enabled=?, updated_by=?, updated_at=now() WHERE id=?",
                    setting.enabled(), actor, id);
        }
        audit.record(request, "connector.update", id, Map.of("enabled", setting.enabled()));
    }
}
