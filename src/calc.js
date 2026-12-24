// calc.js — a small arithmetic evaluator for the calculator tool: integers and decimals with
// + - * / % and parentheses, unary minus, thousands separators tolerated, × and ÷ accepted, and the
// rounding functions a stated rule needs — ceil(x), floor(x), round(x[, places]), abs(x) — with or
// without a "Math." prefix (models write it). No eval. Values are doubles and come back at full
// precision (24 * 10.15 is 243.60000000000002): a result pasted into the next expression is then
// the same number, which a shortened one would not be.

// A hair off a whole number (or off a half, for round) is float noise from the arithmetic before
// it, not a remainder. The allowance grows with the value — a fixed 1e-12 is under one unit in the
// last place past about 8,000, where floor(601.92 * 200) came out as 120383 — but only as the
// noise does: a few units in the last place of the value (8 ε·|x|), and never as much as half a
// unit. At 1e-12 of the value it was a whole unit at 1e12 and floor(1000000000000) came back one
// too many; round(x, 2) moved a cent from five billion. A whole number is itself at any size, and
// a remainder clear of the value's last digits counts (ceil(1000000000.0005) is 1000000001).
const hair = (x, least) => Math.min(0.25, Math.max(least, Math.abs(x) * 8 * Number.EPSILON));
// The whole number x is a hair from, or null. Compared, never added: x + hair is rounded to a
// double again, which past 2e15 carried an exact n.5 up to n + 1.
const whole = (x, least) => { const n = Math.round(x); return Math.abs(x - n) <= hair(x, least) ? n : null; };
// x to the nearest whole number, half away from zero, a hair under the half counting as the half.
const nearest = (x, least) => { const a = Math.abs(x), f = Math.floor(a); return Math.sign(x) * (a - f >= 0.5 - hair(a, least) ? f + 1 : f); };

const FUNCTIONS = {
  ceil: { args: [1, 1], fn: (x) => whole(x, 1e-12) ?? Math.ceil(x) },
  floor: { args: [1, 1], fn: (x) => whole(x, 1e-12) ?? Math.floor(x) },
  round: {
    args: [1, 2],
    fn: (x, places = 0) => {
      if (!Number.isInteger(places) || Math.abs(places) > 15) throw new Error(`round(x, places) takes a whole number of places from -15 to 15, not ${places}`);
      // Half up; a negative number of places rounds to tens, hundreds … with whole-number arithmetic.
      const p = 10 ** Math.abs(places);
      const n = nearest(places < 0 ? x / p : x * p, 1e-9);
      return places < 0 ? n * p : n / p;
    },
  },
  abs: { args: [1, 1], fn: (x) => Math.abs(x) },
};

export function calc(expression) {
  const s = String(expression ?? "").replace(/×/g, "*").replace(/÷/g, "/").replace(/−/g, "-");
  let i = 0;
  // Inside a function's argument list a comma separates arguments, never thousands: read the other
  // way, round(1250/3,2) was 1250/32 and round(70, 0) lost its closing bracket.
  let inArgs = 0;
  const skip = () => { while (i < s.length && /\s/.test(s[i])) i++; };
  const peek = () => { skip(); return s[i]; };
  function number() {
    skip();
    // A thousands separator sits before exactly three digits (1,250 or 1,250,000.5); "1,5" and
    // "12,34" are not numbers here, so the comma is left to be refused.
    const m = (inArgs ? /^\d+(\.\d+)?|^\.\d+/ : /^\d{1,3}(,\d{3})+(?!\d)(\.\d+)?|^\d+(\.\d+)?|^\.\d+/).exec(s.slice(i));
    if (!m) throw new Error(`expected a number at position ${i} in "${s}"`);
    i += m[0].length;
    return Number(m[0].replace(/,/g, ""));
  }
  function call() {
    const m = /^(?:Math\.)?(ceil|floor|round|abs)\s*\(/i.exec(s.slice(i));
    if (!m) return null;
    i += m[0].length;
    const name = m[1].toLowerCase();
    const { args: [least, most], fn } = FUNCTIONS[name];
    inArgs++;
    const args = [expr()];
    // Exactly three digits right behind a comma are the rest of a number written with its
    // separator — never a count of places, which run from -15 to 15. Noted, to refuse the one form
    // the argument count lets through: round(48,000 / 7) is round(48, 0) to the parser, and
    // answered 48. `lead` is the digits the separator follows, when it follows any.
    let thousands = null;
    while (peek() === ",") {
      const tail = /^\d{3}(?!\d)(\.\d+)?/.exec(s.slice(i + 1));
      if (tail && !thousands) thousands = { lead: /(?:^|[^\d.])(\d+)$/.exec(s.slice(0, i))?.[1] ?? "", tail: tail[0] };
      i++;
      args.push(expr());
    }
    inArgs--;
    if (peek() !== ")") throw new Error(`missing ) after ${m[1]}(`);
    i++;
    if (args.length < least || args.length > most) {
      throw new Error(`${name}() takes ${least === most ? `${least} argument` : `${least} or ${most} arguments`}, not ${args.length} — inside a function a comma separates arguments, so write 1250, not 1,250`);
    }
    if (thousands) {
      const { lead, tail } = thousands;
      throw new Error(`${name}() was given "${lead},${tail}" — inside a function a comma separates arguments, never thousands, so write the number without separators${lead ? `: ${lead}${tail}` : " (1250, not 1,250) and the places as a whole number from -15 to 15"}`);
    }
    return fn(...args);
  }
  function factor() {
    const c = peek();
    if (c === "(") {
      // A bracketed group inside an argument list is an expression again: (1,250 * 3) reads as 3750.
      const outer = inArgs;
      inArgs = 0;
      i++;
      const v = expr();
      inArgs = outer;
      if (peek() !== ")") throw new Error("missing )");
      i++;
      return v;
    }
    if (c === "-") { i++; return -factor(); }
    if (c === "+") { i++; return factor(); }
    if (/[A-Za-z]/.test(c ?? "")) { const v = call(); if (v === null) throw new Error(`unknown function at position ${i} in "${s}" (ceil, floor, round, abs)`); return v; }
    return number();
  }
  // Models reach for a power on the cube and density conversions; say what to write instead.
  const noPower = (op) => new Error(`unexpected "${op}" at position ${i} in "${s}" — there is no power operator: multiply it out (x * x * x)`);
  function term() {
    let v = factor();
    for (;;) {
      const c = peek();
      if (c === "*" && s[i + 1] === "*") throw noPower("**");
      if (c === "^") throw noPower("^");
      if (c === "*") { i++; v *= factor(); }
      else if (c === "/") { i++; const d = factor(); if (d === 0) throw new Error("division by zero"); v /= d; }
      else if (c === "%") { i++; const d = factor(); if (d === 0) throw new Error("division by zero"); v %= d; }
      else return v;
    }
  }
  function expr() {
    let v = term();
    for (;;) {
      const c = peek();
      if (c === "+") { i++; v += term(); }
      else if (c === "-") { i++; v -= term(); }
      else return v;
    }
  }
  const v = expr();
  skip();
  if (i < s.length) throw new Error(`unexpected "${s[i]}" at position ${i} in "${s}"`);
  if (!Number.isFinite(v)) throw new Error("not a finite number");
  return v;
}

export const calcTool = {
  name: "calc",
  description: "Evaluate one arithmetic expression in double precision — integers and decimals with + - * / % and parentheses, and ceil(x), floor(x), round(x, places), abs(x) for rounding. Returns { expression, result }. Use it for every calculation instead of arithmetic in your head.",
  parameters: { type: "object", properties: { expression: { type: "string", description: "e.g. (120 + 35) * 4 - 18, or round(2839.0588, 0), or ceil(70.44)" } }, required: ["expression"] },
  impl: async ({ expression }) => ({ expression: String(expression ?? ""), result: calc(expression) }),
};
