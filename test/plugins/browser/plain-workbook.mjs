import { strFromU8, unzipSync } from 'fflate';
import readExcelFile from 'read-excel-file/node';

export async function readPlainWorkbook(buffer) {
  const parts = unzipSync(buffer);
  for (const [path, bytes] of Object.entries(parts)) {
    if (/vba|externalLinks|embeddings|\.bin$/i.test(path) ||
        /<(?:\w+:)?(?:f|hyperlinks?|externalReference|definedName)\b|TargetMode\s*=\s*["']External|macroEnabled/i.test(strFromU8(bytes))) {
      throw new Error('ACTIVE_CONTENT');
    }
  }
  return { parts, sheets: await readExcelFile(buffer, { trim: false }) };
}
