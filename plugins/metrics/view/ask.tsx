// 「问 Agent」与点回用的两个导出，上一版页面库里没有：直接具名导入会让整页变成「请更新 App」，所以从整个模块里取，
// 没有就只画子内容、当作没有要找的。带这两个导出的 App 普及以后删掉本文件，改回从 "coda/view" 导入。
import * as library from "coda/view";

export const Askable: typeof library.Askable = library.Askable ?? (({ children }) => <>{children}</>);
export const useSought: typeof library.useSought = library.useSought ?? (() => undefined);
