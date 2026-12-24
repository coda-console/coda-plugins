import type { ReactNode } from "react";

export interface Item<S> { kind: string; id: string; spec: S }
export interface Read<T> { kind: string; value?: T }
export function records<S>(kind: string): Read<Item<S>[]>;
export function call(item: Item<unknown>, operation: string, input?: unknown): Promise<unknown>;
export function definePage<R extends Record<string, Read<unknown>>>(page: {
  title: string;
  read: R;
  Page: (props: { data: { [K in keyof R]: R[K] extends Read<infer T> ? T : never } }) => ReactNode;
}): void;
