package spec

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"
)

var isoDurationPattern = regexp.MustCompile(`^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$`)

// ParseISODuration parses an ISO-8601 duration such as "PT1.2S", "PT24H", "PT48H", or "P2D".
func ParseISODuration(raw string) (time.Duration, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed == "P" || trimmed == "PT" {
		return 0, fmt.Errorf("invalid ISO-8601 duration %q", raw)
	}
	matches := isoDurationPattern.FindStringSubmatch(trimmed)
	if matches == nil {
		return 0, fmt.Errorf("invalid ISO-8601 duration %q", raw)
	}
	var total time.Duration
	addInt := func(s string, unit time.Duration) error {
		if s == "" {
			return nil
		}
		v, err := strconv.ParseInt(s, 10, 64)
		if err != nil {
			return err
		}
		total += time.Duration(v) * unit
		return nil
	}
	if err := addInt(matches[1], 365*24*time.Hour); err != nil {
		return 0, err
	}
	if err := addInt(matches[2], 30*24*time.Hour); err != nil {
		return 0, err
	}
	if err := addInt(matches[3], 7*24*time.Hour); err != nil {
		return 0, err
	}
	if err := addInt(matches[4], 24*time.Hour); err != nil {
		return 0, err
	}
	if err := addInt(matches[5], time.Hour); err != nil {
		return 0, err
	}
	if err := addInt(matches[6], time.Minute); err != nil {
		return 0, err
	}
	if matches[7] != "" {
		secs, err := strconv.ParseFloat(matches[7], 64)
		if err != nil {
			return 0, err
		}
		total += time.Duration(secs * float64(time.Second))
	}
	return total, nil
}

// FormatISODuration formats a time.Duration into canonical ISO-8601 duration notation (e.g. "PT24H").
func FormatISODuration(d time.Duration) string {
	if d == 0 {
		return "PT0S"
	}
	var b strings.Builder
	b.WriteString("PT")
	if d < 0 {
		b.WriteByte('-')
		d = -d
	}
	hours := d / time.Hour
	d -= hours * time.Hour
	mins := d / time.Minute
	d -= mins * time.Minute
	secs := d / time.Second
	nanos := d % time.Second

	if hours > 0 {
		fmt.Fprintf(&b, "%dH", hours)
	}
	if mins > 0 {
		fmt.Fprintf(&b, "%dM", mins)
	}
	if secs > 0 || nanos > 0 {
		if nanos == 0 {
			fmt.Fprintf(&b, "%dS", secs)
		} else {
			frac := strings.TrimRight(fmt.Sprintf("%09d", nanos), "0")
			fmt.Fprintf(&b, "%d.%sS", secs, frac)
		}
	}
	return b.String()
}
