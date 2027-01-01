-- The engine that wrote the text (TinyASR or tinydam) and its thread count, e.g. "tinydam 4t".
ALTER TABLE feedback ADD COLUMN engine TEXT;
