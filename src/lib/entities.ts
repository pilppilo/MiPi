/** HTML entities as the characters they stand for. Plain text in and out, so scripts can use it outside a Worker too. */

/**
 * Name and code points: what prose uses, and every name in HTML's own list whose character could be part of a web address
 * once a parser has read it (`&sol;`, `&period;`, `&ell;`). Names that differ only in case can stand for two things.
 */
const NAMES =
  "af:2061 AMP:26 amp:26 apos:27 ApplyFunction:2061 ast:2a bernou:212c Bernoullis:212c bne:3d+20e5 bsol:5c " +
  "bull:2022 CapitalDifferentialD:2145 Cayleys:212d circledS:24c8 colon:3a Colone:2a74 comma:2c commat:40 " +
  "complexes:2102 copy:a9 DD:2145 dd:2146 DiacriticalGrave:60 DifferentialD:2146 dollar:24 ee:2147 ell:2113 " +
  "Equal:2a75 equals:3d excl:21 expectation:2130 ExponentialE:2147 exponentiale:2147 ffilig:fb03 fflig:fb00 " +
  "ffllig:fb04 filig:fb01 fjlig:66+6a fllig:fb02 Fouriertrf:2131 frac12:bd frac13:2153 frac14:bc " +
  "frac15:2155 frac16:2159 frac18:215b frac23:2154 frac25:2156 frac34:be frac35:2157 frac38:215c " +
  "frac45:2158 frac56:215a frac58:215d frac78:215e grave:60 GT:3e gt:3e half:bd hamilt:210b Hat:5e " +
  "hellip:2026 HilbertSpace:210b ic:2063 ii:2148 IJlig:132 ijlig:133 Im:2111 image:2111 ImaginaryI:2148 " +
  "imagline:2110 imagpart:2111 incare:2105 integers:2124 InvisibleComma:2063 InvisibleTimes:2062 it:2062 " +
  "lagran:2112 Laplacetrf:2112 lbrace:7b lbrack:5b lcub:7b ldquo:201c Lmidot:13f lmidot:140 lowbar:5f " +
  "lpar:28 lrm:200e lsqb:5b lsquo:2018 LT:3c lt:3c mdash:2014 Mellintrf:2133 midast:2a middot:b7 mldr:2026 " +
  "napos:149 naturals:2115 nbsp:a0 ndash:2013 NegativeMediumSpace:200b NegativeThickSpace:200b " +
  "NegativeThinSpace:200b NegativeVeryThinSpace:200b NewLine:a nldr:2025 NoBreak:2060 num:23 numero:2116 " +
  "nvgt:3e+20d2 nvlt:3c+20d2 order:2134 orderof:2134 ordf:aa ordm:ba oS:24c8 percnt:25 period:2e " +
  "phmmat:2133 planckh:210e plus:2b Poincareplane:210c primes:2119 quaternions:210d quest:3f QUOT:22 " +
  "quot:22 rationals:211a rbrace:7d rbrack:5d rcub:7d rdquo:201d Re:211c real:211c realine:211b " +
  "realpart:211c reals:211d reg:ae rlm:200f rpar:29 rsqb:5d rsquo:2019 semi:3b shy:ad sol:2f sup1:b9 " +
  "sup2:b2 sup3:b3 Tab:9 TRADE:2122 trade:2122 UnderBar:5f verbar:7c vert:7c VerticalLine:7c zeetrf:2128 " +
  "ZeroWidthSpace:200b zwj:200d zwnj:200c";

const NAMED: ReadonlyMap<string, string> = new Map(
  NAMES.trim()
    .split(" ")
    .map((entry) => {
      const [name = "", codes = ""] = entry.split(":");
      return [
        name,
        String.fromCodePoint(...codes.split("+").map((code) => Number.parseInt(code, 16))),
      ] as const;
    }),
);

/** The names HTML also reads without their semicolon. */
export const LOOSE_ENTITIES =
  "AMP|GT|LT|QUOT|amp|frac12|frac14|frac34|gt|lt|ordf|ordm|quot|shy|sup1|sup2|sup3";
const entityWith = (loose: string) =>
  new RegExp(`&(?:#(x[0-9a-f]+|[0-9]+);?|([a-z][a-z0-9]*);|(${loose}))`, "gi");
const IN_TEXT = entityWith(LOOSE_ENTITIES);
/** In an attribute a name without its semicolon isn't one where more follows: `?a=1&quote=2` is a query. */
const IN_ATTRIBUTE = entityWith(`(?:${LOOSE_ENTITIES})(?![=a-z0-9])`);

/** `&aopf;`, `&Ascr;` and `&afr;`: a letter in another hand, which a host name's parser reads as the letter. */
const FANCY_LETTER = /^([a-z])(?:opf|scr|fr)$/i;

/** Decodes numeric entities and the names above; anything else is left as written. */
export function decodeEntities(text: string, where: "text" | "attribute" = "text"): string {
  return text.replace(
    where === "text" ? IN_TEXT : IN_ATTRIBUTE,
    (whole, number: string | undefined, name: string | undefined, loose: string | undefined) => {
      if (number !== undefined) {
        const code = /^x/i.test(number) ? parseInt(number.slice(1), 16) : parseInt(number, 10);
        return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)
          ? String.fromCodePoint(code)
          : whole;
      }
      const wanted = name ?? loose ?? "";
      return (
        NAMED.get(wanted) ??
        NAMED.get(wanted.toLowerCase()) ??
        FANCY_LETTER.exec(wanted)?.[1] ??
        whole
      );
    },
  );
}
