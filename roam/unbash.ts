// Keep the shell parser separate from math so coding-agent guards can load it on demand.
export { forEachChild, parse } from "unbash";
export type * from "unbash";
