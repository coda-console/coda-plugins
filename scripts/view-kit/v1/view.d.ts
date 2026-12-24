// coda/view 的类型（试行，还会改）。由 build.mjs 生成，不要手改。
import type { ComponentProps, ComponentType, ReactElement, ReactNode } from "react";

type Machine = {
    readonly id: string;
    readonly name: string;
};
/** 打开这一页时带的参数（`coda.args`）。 */
type Args = Readonly<Record<string, any>>;
type RecordName = {
    readonly kind: string;
    readonly id: string;
};
type OnMachine = {
    readonly machine: string;
};
type Operations = Record<string, (input?: any) => any>;
/** 一种记录：协议名，加上内容与各操作的类型（只在写代码时有用）。 */
type Kind<Spec = any, Ops = Operations> = {
    readonly name: string;
    readonly types?: readonly [Spec, Ops];
};
/**
 * 声明一种记录。第二个类型参数写它的操作，`query`、`useQuery`、`call` 的输入与结果由它推出：
 * `kind<{ name: string }, { storage(): Storage; purge(input: { before: number }): Report }>("metrics/series@1")`。
 */
declare const kind: <Spec = any, Ops = Operations>(name: string) => Kind<Spec, Ops>;
declare const REF: unique symbol;
/** 读到的一条记录：交给 `call`、`useQuery` 就能对它做事，去的是读到它的那台机器。 */
type Item<Spec = any, Ops = Operations> = {
    readonly id: string;
    readonly spec: Readonly<Spec>;
    readonly [REF]: RecordName & OnMachine & {
        readonly types?: Ops;
    };
};
type OperationOf<Ops> = keyof Ops & string;
type InputOf<Ops, Name extends keyof Ops> = Ops[Name] extends (...input: infer I) => any ? I : never;
type ResultOf<Ops, Name extends keyof Ops> = Ops[Name] extends (...input: any) => infer V ? V : never;
/** 写死的 ID，或从打开这一页时带的参数里取。 */
type Id = string | ((args: Args) => string);
type Filter = {
    readonly scope?: "local" | "available";
    readonly labels?: Readonly<Record<string, string>>;
};
type RecordRead<Spec, Ops> = {
    readonly read: "record";
    readonly kind: Kind<Spec, Ops>;
    readonly id: Id;
};
type RecordsRead<Spec, Ops> = {
    readonly read: "records";
    readonly kind: Kind<Spec, Ops>;
    readonly filter?: Filter;
};
type QueryRead<Spec, Ops, Value> = {
    readonly read: "query";
    readonly kind: Kind<Spec, Ops>;
    readonly operation: string;
    readonly id?: Id;
    readonly filter?: Filter;
    readonly input?: unknown;
    readonly value?: Value;
};
/** 一条记录，跟着变。 */
declare const record: <Spec, Ops>(of: Kind<Spec, Ops>, id: Id) => RecordRead<Spec, Ops>;
/** 一种记录里合筛选的全部，跟着变。 */
declare const records: <Spec, Ops>(of: Kind<Spec, Ops>, filter?: Filter) => RecordsRead<Spec, Ops>;
/** 找到一条记录（给 `id`，或合 `filter` 的第一条），再问它一个只读操作。只在打开、`refresh()` 和恢复连接时读。 */
declare const query: <Spec, Ops, Name extends OperationOf<Ops>>(of: Kind<Spec, Ops>, operation: Name, options?: {
    readonly id?: Id;
    readonly filter?: Filter;
    readonly input?: InputOf<Ops, Name>[0];
}) => QueryRead<Spec, Ops, ResultOf<Ops, Name>>;
type Reads = Readonly<Record<string, RecordRead<any, any> | RecordsRead<any, any> | QueryRead<any, any, any>>>;
/** 声明的每一样，页面拿到的样子。 */
type DataOf<R extends Reads> = {
    readonly [Key in keyof R]: R[Key] extends QueryRead<infer Spec, infer Ops, infer Value> ? Query<Value, Item<Spec, Ops>> : R[Key] extends RecordsRead<infer Spec, infer Ops> ? readonly Item<Spec, Ops>[] : R[Key] extends RecordRead<infer Spec, infer Ops> ? Item<Spec, Ops> : never;
};
/** 没成的一次读或做。`unknown` 是结果不明：可能已经做了，不要说成失败，也不要自动重发。 */
type Failure = {
    readonly message: string;
    readonly code?: string;
    readonly effects?: "none" | "some" | "unknown";
    readonly unknown: boolean;
};
/** 一次读的现状。重读失败时 `value` 还是上次读到的，`error` 写着这次为什么没读到。 */
type Reading<Value> = {
    readonly value?: Value;
    /** 读到 `value` 的时刻；还没读到过就没有。 */
    readonly readAt?: number;
    readonly refreshing: boolean;
    readonly error?: Failure;
    /** 重读一次。读到就交回新的值；没读到，或被更晚的一次重读取代，交回 `undefined`。 */
    refresh(): Promise<Value | undefined>;
};
/** 页面声明的查询：到页面手里时已经读到过，`item` 是被问的那条记录。 */
type Query<Value, Of> = Reading<Value> & {
    readonly value: Value;
    readonly readAt: number;
    readonly item: Of;
};
/** 一次带参数的打开要找的那一条。 */
type Sought<Key extends string = string> = {
    /** 这次打开带来的参数；每次打开都是新的一份，可以拿它当 `useEffect` 的依赖。 */
    readonly args: Readonly<Record<Key, any>>;
    /** 那一条画出来过了，不用再往下找。 */
    readonly found: boolean;
};
type Outcome<Value> = {
    readonly value: Value;
    readonly error?: undefined;
} | {
    readonly value?: undefined;
    readonly error: Failure;
};
/** `warn` 要留意，`bad` 出了错。 */
type Tone = "warn" | "bad";
type TextProps = ComponentProps<"span"> & {
    /** 页标题、大数字、正文（默认）、说明、路径与标识。 */
    readonly look?: "title" | "figure" | "body" | "note" | "code";
    readonly tone?: Tone;
};
/** 一段文字，自己占一行。 */
declare const Text: ({ look, tone, ...props }: TextProps) => ReactElement;
/** 一节：标题，标题右边可以放一句状态或一个按钮。 */
declare const Section: ({ title, aside, children }: {
    readonly title?: string;
    readonly aside?: ReactNode;
    readonly children: ReactNode;
}) => ReactElement;
/** 圈在一起的一块。 */
declare const Card: ({ children }: {
    readonly children: ReactNode;
}) => ReactElement;
/** 一排按钮；`end` 靠右，主操作放最后。 */
declare const Actions: ({ end, children }: {
    readonly end?: boolean;
    readonly children: ReactNode;
}) => ReactElement;
/** 小标签。 */
declare const Tag: ({ tone, children }: {
    readonly tone?: Tone;
    readonly children: ReactNode;
}) => ReactElement;
/** 进度条：`value` 从 0 到 `max`（默认 100），`label` 给读屏念。 */
declare const Progress: ({ label, value, max, tone }: {
    readonly label: string;
    readonly value: number;
    readonly max?: number;
    readonly tone?: Tone;
}) => ReactElement;
/** 几对「名称—数值」，放得下就并排；里面放 `Fact`。 */
declare const Facts: ({ children }: {
    readonly children: ReactNode;
}) => ReactElement;
/** 一对「名称—数值」；`wide` 独占一行。 */
declare const Fact: ({ name, wide, children }: {
    readonly name: string;
    readonly wide?: boolean;
    readonly children: ReactNode;
}) => ReactElement;
/** 还没读到时占位的几行。 */
declare const Skeleton: ({ lines }: {
    readonly lines?: number;
}) => ReactElement;
/** 夹在内容里的一句提示，下面可以带按钮。 */
declare const Banner: ({ tone, actions, children }: {
    readonly tone?: Tone;
    readonly actions?: ReactNode;
    readonly children: ReactNode;
}) => ReactElement;
/** 整页没有内容：一句标题、一句说明，下面可以带按钮。 */
declare const Empty: ({ title, text, children }: {
    readonly title: string;
    readonly text?: string;
    readonly children?: ReactNode;
}) => ReactElement;
type ButtonProps = ComponentProps<"button"> & {
    /** 一处只放一个 `primary`；`plain` 没有底色。 */
    readonly look?: "primary" | "normal" | "plain";
    /** 做了收不回来的事。 */
    readonly danger?: boolean;
    /** 正在做：按不动，焦点还在。 */
    readonly pending?: boolean;
};
declare const Button: ({ look, danger, pending, disabled, ...props }: ButtonProps) => ReactElement;
type FieldProps<Tag extends "input" | "textarea"> = Omit<ComponentProps<Tag>, "onChange" | "value"> & {
    /** 给读屏念的名字。 */
    readonly label: string;
    readonly value: string;
    readonly onValueChange: (value: string) => void;
};
type InputProps = FieldProps<"input">;
/** 一行输入。带标题、单位的表单行用 `InputRow`；别处要定宽用 `style`。 */
declare const Input: ({ label, onValueChange, ...props }: InputProps) => ReactElement;
type InputRowProps = Omit<InputProps, "label" | "title"> & {
    readonly title: string;
    readonly unit?: string;
    /** 输入框下面的说明。 */
    readonly note?: ReactNode;
};
/** 表单的一行：左边标题，右边输入框加单位，下面可以带说明。输入框宽度由 `type` 定。 */
declare const InputRow: ({ title, unit, note, ...input }: InputRowProps) => ReactElement;
type TextAreaProps = FieldProps<"textarea">;
/** 多行输入，随内容长高。 */
declare const TextArea: ({ label, onValueChange, ...props }: TextAreaProps) => ReactElement;
/** 分段选择，总有一项选中。`items` 是值到名字。 */
declare const Choice: <Value extends string>({ label, value, onChange, items }: {
    readonly label: string;
    readonly value: Value;
    readonly onChange: (value: Value) => void;
    readonly items: Readonly<Record<Value, string>>;
}) => ReactElement;
/** 原地展开的一块；收起时里面的内容不在，展开才读得到的可以放进去再读。 */
declare const Collapsible: ({ title, open, onOpenChange, children }: {
    readonly title: ReactNode;
    readonly open?: boolean;
    readonly onOpenChange?: (open: boolean) => void;
    readonly children: ReactNode;
}) => ReactElement;
/** 一行的样子：标题、一行说明、行尾的状态或小控件。放在 `List` 的 `row` 里，也可以单独用。`wrap` 让标题和说明都换行显示完，不截断；窄的地方说明排到标题和状态下面，占整行。 */
declare const Row: ({ title, note, status, tone, wrap }: {
    readonly title: ReactNode;
    readonly note?: ReactNode;
    readonly status?: ReactNode;
    readonly tone?: Tone;
    readonly wrap?: boolean;
}) => ReactElement;
type ListProps<T> = {
    readonly label: string;
    readonly items: readonly T[];
    readonly row: ComponentType<{
        item: T;
    }>;
    /** 一条都没有时的一句话。 */
    readonly empty: string;
} & ({
    readonly detail?: undefined;
} | {
    /** 点一行就在原地展开它；同时只展开一行。 */
    readonly detail: ComponentType<{
        item: T;
    }>;
    /** 展开着的那行的 `id`。 */
    readonly open: string | null;
    readonly onOpen: (id: string | null) => void;
});
/** 一组行。`row` 与 `detail` 是写在外面的组件；只有自己那条变了的行才重画。 */
declare const List: <T extends {
    readonly id: string;
}>(props: ListProps<T>) => ReactElement;
type LayerProps = {
    readonly title: string;
    readonly open: boolean;
    readonly onOpenChange: (open: boolean) => void;
    /** 打开它的按钮，关掉后焦点回到这里。 */
    readonly trigger: ReactElement;
    readonly children: ReactNode;
};
/** 从按钮旁弹出的一小块。要打字的用 `Modal`，它会让开 iPhone 的键盘。 */
declare const Popover: ({ title, open, onOpenChange, trigger, children }: LayerProps) => ReactElement;
type ModalProps = LayerProps & {
    readonly actions?: ReactNode;
};
/** 盖住页面的一块：先答完它。`actions` 是底部那排按钮，主操作放最后。 */
declare const Modal: (props: ModalProps) => ReactElement;
type AskableProps = {
    /** 这一条的名字，与种类的名词（「序列」）一起成为引用的标签。 */
    readonly title: string;
    readonly kind: string;
    /** 没选中文字时放进去的纯文本，点「问 Agent」那一刻才取。 */
    readonly excerpt: () => string;
    /** 回到这一条时打开页面用的参数，在这一页里只属于这一条。 */
    readonly args: Args;
    readonly children: ReactNode;
};
/**
 * 能问、能点回的一条：旁边有能写的输入框时带「问 Agent」按钮；用同样的 `args` 打开这一页，就滚到它并标一下。
 * 里面有按钮，不能放进本身是按钮的行：带 `detail` 的 `List` 把它放在 `detail` 里。
 */
declare function Askable({ title, kind, excerpt, args, children }: AskableProps): ReactElement;
/**
 * 点引用回来要找的那一条，参数恰好是 `names` 这几个键；没有就是 `undefined`。目标可能在折叠或分页里时用：
 * `args` 换了就展开，还没 `found` 就接着读下一页。展开了没有、读到第几页记在页面自己的状态里，`found` 变真后别收回去。
 */
declare function useSought<const Name extends string>(...names: Name[]): Sought<Name> | undefined;
/**
 * 页面里临时要的一次读（翻页、预演）：同一条记录、操作和输入只读一次，换了输入就从头来。
 * `item` 是 `undefined` 或 `input` 是 `null` 时先不读。
 */
declare function useQuery<Spec, Ops, Name extends OperationOf<Ops>>(item: Item<Spec, Ops> | undefined, operation: Name, input?: InputOf<Ops, Name>[0] | null): Reading<ResultOf<Ops, Name>>;
/** 对一条记录做事；写在 `useAction()` 的 `run` 里。 */
declare const call: <Spec, Ops, Name extends OperationOf<Ops>>(item: Item<Spec, Ops>, operation: Name, ...input: InputOf<Ops, Name>) => Promise<ResultOf<Ops, Name>>;
type Action = {
    readonly pending: boolean;
    /** 上一次为什么没成；`unknown` 是结果不明。再跑一次或 `clear()` 就没了。 */
    readonly error?: Failure;
    /** 同时只跑一次：在做时再叫它，什么也不做，交回 `undefined`。`work` 里只放调用，输入先校验好。 */
    run<Value>(work: () => Promise<Value>): Promise<Outcome<Value> | undefined>;
    clear(): void;
};
declare function useAction(): Action;
/** 这一页的机器此刻连不上。 */
declare function useOffline(): boolean;
/** 同 `useState`，页面收起再打开时还在。只放筛选、展开了哪行这类小东西。 */
declare function useKept<Value>(key: string, initial: Value): [Value, (value: Value) => void];
/** 放进剪贴板。 */
declare const copy: (text: string) => Promise<void>;
/** 画一次临时的读：没读到时占位，没读成说原因给「重试」，重读失败时旧内容还在。还没开始读就什么也不画。 */
declare function Answer<Value>({ of, children }: {
    readonly of: Reading<Value>;
    readonly children: (value: Value) => ReactNode;
}): ReactNode;
/** 一次动作没成：分清没有做与结果不明。没有错就什么也不画。 */
declare const Problem: ({ error }: {
    readonly error: Failure | undefined;
}) => ReactNode;
type PageProps<R extends Reads> = {
    readonly data: DataOf<R>;
    readonly machine: Machine;
};
type PageSpec<R extends Reads> = {
    readonly title: string;
    readonly read: R;
    /** 读到了但没有内容时画什么；交回空值就照常画 `Page`。 */
    readonly empty?: (data: DataOf<R>) => ReactNode;
    readonly Page: ComponentType<PageProps<R>>;
};
/** 一页：标题、要读什么、怎么画。加载、读不到、没有权限、不在了、断线由库画。导入这个模块就开始画。 */
declare function definePage<const R extends Reads>(spec: PageSpec<R>): void;
type DraftFieldProps<Spec> = {
    readonly title: string;
    readonly item: Item<Spec, any>;
    /** `item.spec` 里的哪一段文字。 */
    readonly field: keyof Spec & string;
    /** 存 `text`；`from` 是动手改时记录里的，交给提供方核对有没有被别人改过。 */
    readonly save: (text: string, from: string) => Promise<unknown>;
};
/** 直接改记录里的一段文字：停笔就存，断线先留着，别处同时改了让人选，输入法组字时不存。 */
declare function DraftField<Spec>(props: DraftFieldProps<Spec>): ReactElement;

export { kind, query, record, records };
export type { Args, DataOf, Failure, Filter, Item, Kind, Machine, Outcome, Query, Reading };
export { Askable, useSought };
export { Answer, DraftField, Problem, call, copy, definePage, useAction, useKept, useOffline, useQuery };
export type { Action, PageProps };
export { Actions, Banner, Button, Card, Choice, Collapsible, Empty, Fact, Facts, Input, InputRow, List, Modal, Popover, Progress, Row, Section, Skeleton, Tag, Text, TextArea };
export type { Tone };
