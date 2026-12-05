/**
 * Not the game's: an object as a structured clone left it (`postMessage` from a worker: plain data, no prototype) made
 * an instance of a class again, in place (the objects that share it keep sharing it): its own fields are the class's.
 */
export function reviveAs<T extends object>(data: T, prototype: T): T {
    if (Object.getPrototypeOf(data) !== prototype) {
        Object.setPrototypeOf(data, prototype);
    }
    return data;
}
