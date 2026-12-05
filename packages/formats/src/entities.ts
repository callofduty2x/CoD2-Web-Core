/** One entity of a map: its key / value pairs (`classname`, `origin`, `model`, ...). */
export type Entity = Record<string, string>;

/** Parses an entity string: `{ "key" "value" ... }` blocks. */
export function parseEntities(text: string): Entity[] {
    const entities: Entity[] = [];
    const block = /\{([^}]*)\}/g;
    const pair = /"([^"]*)"\s+"([^"]*)"/g;
    for (let m = block.exec(text); m; m = block.exec(text)) {
        const entity: Entity = {};
        for (let p = pair.exec(m[1]); p; p = pair.exec(m[1])) {
            entity[p[1]] = p[2];
        }
        entities.push(entity);
    }
    return entities;
}

/** A vector value like `"12 -4.5 100"`. */
export function entityVector(entity: Entity, key: string, fallback: [number, number, number] = [0, 0, 0]): [number, number, number] {
    const v = entity[key];
    if (!v) {
        return fallback;
    }
    const parts = v.trim().split(/\s+/).map(Number);
    return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
}
