package sqlstore

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"

	"portloom.dev/portloom-go/pkg/core"
	"portloom.dev/portloom-go/pkg/spec"
)

// SQLUnitOfWork runs aggregate, child, outbox, inbox, and timer writes in one atomic *sql.Tx.
type SQLUnitOfWork struct {
	db *sql.DB
}

func NewSQLUnitOfWork(db *sql.DB) *SQLUnitOfWork {
	return &SQLUnitOfWork{db: db}
}

func (u *SQLUnitOfWork) RunInTx(ctx context.Context, fn func(txCtx context.Context) error) error {
	if existing, ok := ctx.Value(txContextKey{}).(*sql.Tx); ok && existing != nil {
		return fn(ctx)
	}
	tx, err := u.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	txCtx := context.WithValue(ctx, txContextKey{}, tx)
	defer func() {
		if r := recover(); r != nil {
			_ = tx.Rollback()
			panic(r)
		}
	}()
	if err := fn(txCtx); err != nil {
		_ = tx.Rollback()
		return err
	}
	return tx.Commit()
}

// SQLOutboxStore implements runtime.OutboxStore on portloom_outbox.
type SQLOutboxStore struct {
	db      *sql.DB
	dialect Dialect
}

func NewSQLOutboxStore(db *sql.DB, dialect Dialect) *SQLOutboxStore {
	return &SQLOutboxStore{db: db, dialect: dialect}
}

func (s *SQLOutboxStore) Append(ctx context.Context, env core.EventEnvelope) error {
	return s.insertRow(ctx, env.EventID, env, false, "")
}

func (s *SQLOutboxStore) AppendDeadLetter(ctx context.Context, dlqChannel string, env core.EventEnvelope, reason string) error {
	dlqEnv := env
	dlqEnv.EventID = env.EventID + ":dlq:" + uuid.NewString()
	dlqEnv.Channel = dlqChannel
	if len(reason) > 1024 {
		reason = reason[:1024]
	}
	return s.insertRow(ctx, dlqEnv.EventID, dlqEnv, true, reason)
}

func (s *SQLOutboxStore) insertRow(ctx context.Context, rowID string, env core.EventEnvelope, deadLetter bool, reason string) error {
	payloadJSON := "null"
	if env.Payload != nil {
		bytes, err := json.Marshal(env.Payload)
		if err != nil {
			return fmt.Errorf("marshal outbox payload: %w", err)
		}
		payloadJSON = string(bytes)
	}
	phs := make([]string, 13)
	for i := range phs {
		phs[i] = s.dialect.Placeholder(i + 1)
	}
	query := fmt.Sprintf(`INSERT INTO portloom_outbox (
		event_id, channel, event_type, ordering_key, correlation_id, traceparent,
		occurred_at, payload_type, payload_json, published, attempts, dead_letter, dead_letter_reason
	) VALUES (%s)`, strings.Join(phs, ", "))
	var ordKey, corrID, tp, dlqReason any
	if env.OrderingKey != "" {
		ordKey = env.OrderingKey
	}
	if env.CorrelationID != "" {
		corrID = env.CorrelationID
	}
	if env.Traceparent != "" {
		tp = env.Traceparent
	}
	if reason != "" {
		dlqReason = reason
	}
	q := activeQuerier(ctx, s.db)
	_, err := q.ExecContext(ctx, query,
		rowID, env.Channel, env.EventType, ordKey, corrID, tp,
		s.dialect.TimestampParam(env.OccurredAt), nil, payloadJSON,
		s.dialect.BoolParam(false), 0, s.dialect.BoolParam(deadLetter), dlqReason)
	return err
}

func (s *SQLOutboxStore) Pending(ctx context.Context) ([]core.OutboxMessage, error) {
	query := fmt.Sprintf(`SELECT event_id, channel, event_type, ordering_key, correlation_id, traceparent,
		occurred_at, payload_json, published, attempts
		FROM portloom_outbox
		WHERE dead_letter = %s AND published = %s
		ORDER BY occurred_at ASC, event_id ASC`,
		s.dialect.Placeholder(1), s.dialect.Placeholder(2))
	q := activeQuerier(ctx, s.db)
	rows, err := q.QueryContext(ctx, query, s.dialect.BoolParam(false), s.dialect.BoolParam(false))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []core.OutboxMessage
	for rows.Next() {
		env, pub, att, err := scanOutboxRow(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, core.OutboxMessage{Envelope: env, Published: pub, Attempts: att})
	}
	return out, rows.Err()
}

func (s *SQLOutboxStore) MarkPublished(ctx context.Context, eventID string) error {
	query := fmt.Sprintf("UPDATE portloom_outbox SET published = %s, attempts = attempts + 1 WHERE event_id = %s",
		s.dialect.Placeholder(1), s.dialect.Placeholder(2))
	_, err := activeQuerier(ctx, s.db).ExecContext(ctx, query, s.dialect.BoolParam(true), eventID)
	return err
}

func (s *SQLOutboxStore) AllEvents(ctx context.Context) ([]core.EventEnvelope, error) {
	query := fmt.Sprintf(`SELECT event_id, channel, event_type, ordering_key, correlation_id, traceparent,
		occurred_at, payload_json, published, attempts
		FROM portloom_outbox
		WHERE dead_letter = %s
		ORDER BY occurred_at ASC, event_id ASC`, s.dialect.Placeholder(1))
	return s.queryEnvelopes(ctx, query, s.dialect.BoolParam(false))
}

func (s *SQLOutboxStore) EventsOnChannel(ctx context.Context, channel string) ([]core.EventEnvelope, error) {
	query := fmt.Sprintf(`SELECT event_id, channel, event_type, ordering_key, correlation_id, traceparent,
		occurred_at, payload_json, published, attempts
		FROM portloom_outbox
		WHERE dead_letter = %s AND channel = %s
		ORDER BY occurred_at ASC, event_id ASC`, s.dialect.Placeholder(1), s.dialect.Placeholder(2))
	return s.queryEnvelopes(ctx, query, s.dialect.BoolParam(false), channel)
}

func (s *SQLOutboxStore) DeadLetters(ctx context.Context, channel string) ([]core.EventEnvelope, error) {
	query := fmt.Sprintf(`SELECT event_id, channel, event_type, ordering_key, correlation_id, traceparent,
		occurred_at, payload_json, published, attempts
		FROM portloom_outbox
		WHERE dead_letter = %s AND channel = %s
		ORDER BY occurred_at ASC, event_id ASC`, s.dialect.Placeholder(1), s.dialect.Placeholder(2))
	return s.queryEnvelopes(ctx, query, s.dialect.BoolParam(true), channel)
}

func (s *SQLOutboxStore) queryEnvelopes(ctx context.Context, query string, args ...any) ([]core.EventEnvelope, error) {
	rows, err := activeQuerier(ctx, s.db).QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []core.EventEnvelope
	for rows.Next() {
		env, _, _, err := scanOutboxRow(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, env)
	}
	return out, rows.Err()
}

func scanOutboxRow(rows *sql.Rows) (core.EventEnvelope, bool, int, error) {
	var eventID, channel, eventType, payloadJSON string
	var ordKey, corrID, tp sql.NullString
	var rawOccurred, rawPub any
	var attempts int
	if err := rows.Scan(&eventID, &channel, &eventType, &ordKey, &corrID, &tp, &rawOccurred, &payloadJSON, &rawPub, &attempts); err != nil {
		return core.EventEnvelope{}, false, 0, err
	}
	var payload map[string]any
	if payloadJSON != "" && payloadJSON != "null" {
		_ = json.Unmarshal([]byte(payloadJSON), &payload)
	}
	return core.EventEnvelope{
		EventID:       eventID,
		Channel:       channel,
		EventType:     eventType,
		OrderingKey:   ordKey.String,
		CorrelationID: corrID.String,
		Traceparent:   tp.String,
		OccurredAt:    ParseTimestamp(rawOccurred),
		Payload:       payload,
	}, ParseBool(rawPub), attempts, nil
}

// SQLInboxStore implements runtime.InboxStore using INSERT ... SELECT ... WHERE NOT EXISTS
// so duplicate checks never abort a surrounding PostgreSQL transaction.
type SQLInboxStore struct {
	db      *sql.DB
	dialect Dialect
	nowFn   func() time.Time
}

func NewSQLInboxStore(db *sql.DB, dialect Dialect, nowFn func() time.Time) *SQLInboxStore {
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}
	return &SQLInboxStore{db: db, dialect: dialect, nowFn: nowFn}
}

func (s *SQLInboxStore) MarkIfAbsent(ctx context.Context, subscriptionID, idempotencyKey string) (bool, error) {
	query := fmt.Sprintf(`INSERT INTO portloom_inbox (subscription_id, idempotency_key, processed_at)
		SELECT %s, %s, %s
		WHERE NOT EXISTS (
			SELECT 1 FROM portloom_inbox
			WHERE subscription_id = %s AND idempotency_key = %s
		)`,
		s.dialect.Placeholder(1), s.dialect.Placeholder(2), s.dialect.Placeholder(3),
		s.dialect.Placeholder(4), s.dialect.Placeholder(5))
	res, err := activeQuerier(ctx, s.db).ExecContext(ctx, query,
		subscriptionID, idempotencyKey, s.dialect.TimestampParam(s.nowFn()),
		subscriptionID, idempotencyKey)
	if err != nil {
		msg := strings.ToLower(err.Error())
		if strings.Contains(msg, "duplicate") || strings.Contains(msg, "unique") || strings.Contains(msg, "primary key") {
			return false, nil
		}
		return false, err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, err
	}
	return n > 0, nil
}

// SQLTimerStore implements runtime.TimerStore on portloom_timers.
type SQLTimerStore struct {
	db      *sql.DB
	dialect Dialect
}

func NewSQLTimerStore(db *sql.DB, dialect Dialect) *SQLTimerStore {
	return &SQLTimerStore{db: db, dialect: dialect}
}

func (s *SQLTimerStore) Arm(ctx context.Context, timer core.ScheduledTimer) error {
	phs := make([]string, 13)
	for i := range phs {
		phs[i] = s.dialect.Placeholder(i + 1)
	}
	query := fmt.Sprintf(`INSERT INTO portloom_timers (
		timer_id, slice_name, aggregate_id, aggregate_id_type, timer_name, flow_name,
		in_states, due_at, repeat_every, max_occurrences, occurrences_fired, cancelled, completed
	) VALUES (%s)`, strings.Join(phs, ", "))
	idType := "java.lang.String"
	if _, err := uuid.Parse(timer.AggregateID); err == nil {
		idType = "java.util.UUID"
	}
	var repeatEvery any
	if timer.HasRepeat {
		repeatEvery = spec.FormatISODuration(timer.RepeatEvery)
	}
	var maxOcc any
	if timer.MaxOccurrences != nil {
		maxOcc = *timer.MaxOccurrences
	}
	_, err := activeQuerier(ctx, s.db).ExecContext(ctx, query,
		timer.TimerID, timer.SliceName, timer.AggregateID, idType, timer.TimerName, timer.FlowName,
		strings.Join(timer.InStates, ","), s.dialect.TimestampParam(timer.DueAt),
		repeatEvery, maxOcc, timer.OccurrencesFired,
		s.dialect.BoolParam(timer.Cancelled), s.dialect.BoolParam(timer.Completed))
	return err
}

func (s *SQLTimerStore) CancelTimersLeavingState(ctx context.Context, sliceName, aggregateID, newState string) error {
	active, err := s.ActiveTimersFor(ctx, sliceName, aggregateID)
	if err != nil {
		return err
	}
	for _, t := range active {
		keep := false
		for _, st := range t.InStates {
			if st == newState {
				keep = true
				break
			}
		}
		if !keep {
			if err := s.Update(ctx, t.Cancel()); err != nil {
				return err
			}
		}
	}
	return nil
}

func (s *SQLTimerStore) FindDue(ctx context.Context, now time.Time) ([]core.ScheduledTimer, error) {
	query := fmt.Sprintf(`SELECT timer_id, slice_name, aggregate_id, timer_name, flow_name,
		in_states, due_at, repeat_every, max_occurrences, occurrences_fired, cancelled, completed
		FROM portloom_timers
		WHERE cancelled = %s AND completed = %s AND due_at <= %s
		ORDER BY due_at ASC, timer_id ASC`,
		s.dialect.Placeholder(1), s.dialect.Placeholder(2), s.dialect.Placeholder(3))
	return s.queryTimers(ctx, query, s.dialect.BoolParam(false), s.dialect.BoolParam(false), s.dialect.TimestampParam(now))
}

func (s *SQLTimerStore) Update(ctx context.Context, timer core.ScheduledTimer) error {
	query := fmt.Sprintf(`UPDATE portloom_timers
		SET due_at = %s, occurrences_fired = %s, cancelled = %s, completed = %s
		WHERE timer_id = %s`,
		s.dialect.Placeholder(1), s.dialect.Placeholder(2), s.dialect.Placeholder(3),
		s.dialect.Placeholder(4), s.dialect.Placeholder(5))
	_, err := activeQuerier(ctx, s.db).ExecContext(ctx, query,
		s.dialect.TimestampParam(timer.DueAt), timer.OccurrencesFired,
		s.dialect.BoolParam(timer.Cancelled), s.dialect.BoolParam(timer.Completed), timer.TimerID)
	return err
}

func (s *SQLTimerStore) ActiveTimersFor(ctx context.Context, sliceName, aggregateID string) ([]core.ScheduledTimer, error) {
	query := fmt.Sprintf(`SELECT timer_id, slice_name, aggregate_id, timer_name, flow_name,
		in_states, due_at, repeat_every, max_occurrences, occurrences_fired, cancelled, completed
		FROM portloom_timers
		WHERE cancelled = %s AND completed = %s AND slice_name = %s AND aggregate_id = %s
		ORDER BY due_at ASC, timer_id ASC`,
		s.dialect.Placeholder(1), s.dialect.Placeholder(2), s.dialect.Placeholder(3), s.dialect.Placeholder(4))
	return s.queryTimers(ctx, query, s.dialect.BoolParam(false), s.dialect.BoolParam(false), sliceName, aggregateID)
}

func (s *SQLTimerStore) queryTimers(ctx context.Context, query string, args ...any) ([]core.ScheduledTimer, error) {
	rows, err := activeQuerier(ctx, s.db).QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []core.ScheduledTimer
	for rows.Next() {
		var t core.ScheduledTimer
		var inStatesRaw string
		var rawDue, rawCancel, rawComplete any
		var repeatRaw sql.NullString
		var maxOcc sql.NullInt64
		if err := rows.Scan(&t.TimerID, &t.SliceName, &t.AggregateID, &t.TimerName, &t.FlowName,
			&inStatesRaw, &rawDue, &repeatRaw, &maxOcc, &t.OccurrencesFired, &rawCancel, &rawComplete); err != nil {
			return nil, err
		}
		if strings.TrimSpace(inStatesRaw) != "" {
			t.InStates = strings.Split(inStatesRaw, ",")
		}
		t.DueAt = ParseTimestamp(rawDue)
		if repeatRaw.Valid && strings.TrimSpace(repeatRaw.String) != "" {
			if d, err := spec.ParseISODuration(repeatRaw.String); err == nil {
				t.HasRepeat = true
				t.RepeatEvery = d
			}
		}
		if maxOcc.Valid {
			v := int(maxOcc.Int64)
			t.MaxOccurrences = &v
		}
		t.Cancelled = ParseBool(rawCancel)
		t.Completed = ParseBool(rawComplete)
		out = append(out, t)
	}
	return out, rows.Err()
}

// ResetTables deletes all slice rows (children first) and infrastructure rows.
func ResetTables(ctx context.Context, db *sql.DB, doc *spec.Document) error {
	for _, slName := range doc.Extension.SliceOrder {
		sl := doc.Extension.Slices[slName]
		if sl.Relational == nil {
			continue
		}
		for _, childField := range sl.Relational.ChildOrder {
			child := sl.Relational.Children[childField]
			if _, err := db.ExecContext(ctx, "DELETE FROM "+child.Table); err != nil {
				return err
			}
		}
		if _, err := db.ExecContext(ctx, "DELETE FROM "+sl.Relational.Table); err != nil {
			return err
		}
	}
	for _, tbl := range []string{"portloom_timers", "portloom_inbox", "portloom_outbox"} {
		if _, err := db.ExecContext(ctx, "DELETE FROM "+tbl); err != nil {
			return err
		}
	}
	return nil
}
