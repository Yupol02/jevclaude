/** Lower-case and fold Turkish letters so rules can be written in ASCII (length is preserved). */
export function fold(s: string): string {
  const map: Record<string, string> = {
    İ: "i",
    I: "i",
    ı: "i",
    Ş: "s",
    ş: "s",
    Ğ: "g",
    ğ: "g",
    Ü: "u",
    ü: "u",
    Ö: "o",
    ö: "o",
    Ç: "c",
    ç: "c",
  };
  return s.replace(/[İIıŞşĞğÜüÖöÇç]/g, (c) => map[c]!).toLowerCase();
}
