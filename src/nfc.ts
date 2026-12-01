const ASCII = /^[\x00-\x7f]*$/;

/**
 * Unicode NFC. Every virtual path (Sitefile operands, names read from the
 * context, archive entries, plugin outputs) is stored in NFC, so NFC and NFD
 * spellings of a name are the same path on every OS.
 */
export function nfc(s: string): string {
  return ASCII.test(s) ? s : s.normalize('NFC');
}
