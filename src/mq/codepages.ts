import { decodeEbcdic, isEbcdicCodepage } from '../core/ebcdic';

/**
 * What an MQ CCSID means as characters, for the ones a message is likely to be
 * in: UTF-8, the Latin-1 family, the PC pages, UTF-16, and the single-byte EBCDIC pages
 * Shift+F3 already knows. Anything else is undefined, and is shown as hex
 * rather than guessed at.
 */
export function decodeCcsid(bytes: Uint8Array, ccsid: number, littleEndian = false): string | undefined {
  const ebcdic = ebcdicPage(ccsid);
  if (ebcdic) return decodeEbcdic(bytes, ebcdic);
  const pc = PC_PAGES[ccsid];
  if (pc !== undefined) return decodePc(bytes, pc);
  const label = WEB_LABELS[ccsid];
  if (label === undefined) return undefined;
  // 1200 is UTF-16 in the byte order of the message's integers; 1202 is
  // little-endian whatever they are.
  if (label === 'utf-16') {
    return new TextDecoder(littleEndian || ccsid === 1202 ? 'utf-16le' : 'utf-16be').decode(bytes);
  }
  return new TextDecoder(label).decode(bytes);
}

/**
 * The PC pages, which no WHATWG label decodes and which a message from a
 * Windows application is in by default (850). Their lower half is ASCII; this
 * is the upper half, x'80' to x'FF', as Python's cp850 and cp437 codecs have it.
 */
const PC_PAGES: Record<number, string> = {
  437: "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ",
  850: "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜø£Ø×ƒáíóúñÑªº¿®¬½¼¡«»░▒▓│┤ÁÂÀ©╣║╗╝¢¥┐└┴┬├─┼ãÃ╚╔╩╦╠═╬¤ðÐÊËÈıÍÎÏ┘┌█▄¦Ì▀ÓßÔÒõÕµþÞÚÛÙýÝ¯´­±‗¾¶§÷¸°¨·¹³²■ ",
};

function decodePc(bytes: Uint8Array, upper: string): string {
  let out = '';
  for (const byte of bytes) out += byte < 0x80 ? String.fromCharCode(byte) : upper[byte - 0x80];
  return out;
}

/** The EBCDIC page `ebcdic.ts` decodes this CCSID with, if it is one. */
export function ebcdicPage(ccsid: number): string | undefined {
  const name = `IBM-${String(ccsid).padStart(3, '0')}`;
  return isEbcdicCodepage(name) ? name : undefined;
}

export function knownCcsid(ccsid: number): boolean {
  return ebcdicPage(ccsid) !== undefined || PC_PAGES[ccsid] !== undefined || WEB_LABELS[ccsid] !== undefined;
}

/** CCSIDs the WHATWG decoder that Node carries has a name for. */
const WEB_LABELS: Record<number, string> = {
  367: 'ascii',
  819: 'iso-8859-1',
  912: 'iso-8859-2',
  923: 'iso-8859-15',
  1200: 'utf-16',
  1202: 'utf-16',
  1208: 'utf-8',
  13488: 'utf-16',
  1250: 'windows-1250',
  1251: 'windows-1251',
  1252: 'windows-1252',
  5348: 'windows-1252',
};
