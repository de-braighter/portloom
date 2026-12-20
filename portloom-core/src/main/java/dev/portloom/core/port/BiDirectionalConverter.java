package dev.portloom.core.port;

import java.util.Objects;
import java.util.function.Function;

/**
 * Typed bidirectional value converter used by declarative wire/storage field mappings.
 *
 * @param <L> source/wire/storage representation (or generated field bundle record)
 * @param <R> domain representation (e.g. a value object record)
 */
public interface BiDirectionalConverter<L, R> {

    R toRight(L left);

    L toLeft(R right);

    static <L, R> BiDirectionalConverter<L, R> of(Function<L, R> toRight, Function<R, L> toLeft) {
        Objects.requireNonNull(toRight, "toRight must not be null");
        Objects.requireNonNull(toLeft, "toLeft must not be null");
        return new BiDirectionalConverter<>() {
            @Override
            public R toRight(L left) {
                return toRight.apply(left);
            }

            @Override
            public L toLeft(R right) {
                return toLeft.apply(right);
            }
        };
    }
}
