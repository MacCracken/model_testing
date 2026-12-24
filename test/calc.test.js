// The calculator tool: exact arithmetic, and the rounding functions a stated rule needs — the
// forms models actually write (ceil, Math.ceil, round(x, 1), a % b) — with the errors named.
import { test } from "node:test";
import assert from "node:assert/strict";
import { calc, calcTool } from "../src/calc.js";

test("arithmetic, precedence, unary minus, separators, the × and ÷ signs", () => {
  assert.equal(calc("(120 + 35) * 4 - 18"), 602);
  assert.equal(calc("1,250 / 4"), 312.5);
  assert.equal(calc("-3 * -(2 + 1)"), 9);
  assert.equal(calc("6 × 7 ÷ 3"), 14);
  assert.equal(calc("2 + 3 * 4"), 14);
  assert.throws(() => calc("1 / 0"), /division by zero/);
  assert.throws(() => calc("2 +"), /expected a number/);
  assert.throws(() => calc("(2 + 3"), /missing \)/);
});

test("rounding functions: ceil, floor, round with places, abs, the Math. prefix, modulo; unknown names are refused by name", async () => {
  assert.equal(calc("ceil(70.44)"), 71);
  assert.equal(calc("Math.ceil(23.506807887731263)"), 24);
  assert.equal(calc("floor(17.9)"), 17);
  assert.equal(calc("round(2839.0588)"), 2839);
  assert.equal(calc("round(21.31884, 1)"), 21.3);
  assert.equal(calc("round(162.2980625, 1)"), 162.3);
  assert.equal(calc("round(2.675, 2)"), 2.68, "half up, without the binary surprise");
  assert.equal(calc("abs(-4.5)"), 4.5);
  assert.equal(calc("ceil(2803.030303030303 / 3600)"), 1);
  assert.equal(calc("ceil(71.001)"), 72);
  assert.equal(calc("ceil(71.0000000000001)"), 71, "a floating-point hair above a whole number is that number");
  assert.equal(calc("23.5 % 1"), 0.5);
  assert.equal(calc("10 % 3 + FLOOR(2.9)"), 3);
  assert.throws(() => calc("sqrt(4)"), /unknown function .*\(ceil, floor, round, abs\)/);
  assert.throws(() => calc("ceil(1"), /missing \) after ceil\(/);
  const out = await calcTool.impl({ expression: "round(97.0570, 1)" });
  assert.deepEqual(out, { expression: "round(97.0570, 1)", result: 97.1 });
  assert.match(calcTool.description, /ceil\(x\), floor\(x\), round\(x, places\), abs\(x\)/);
});

test("inside a function a comma separates arguments: round(x, places) works when x ends in a whole number", () => {
  assert.equal(calc("round(1250/3,2)"), 416.67, "not 1250/32");
  assert.equal(calc("round(120/7, 1)"), 17.1);
  assert.equal(calc("round(22*14,0)"), 308);
  assert.equal(calc("round(7,2)"), 7);
  assert.equal(calc("round(84,0)"), 84);
  assert.equal(calc("round(70, 0)"), 70);
  assert.equal(calc("round(22900 / 60, 0)"), 382);
  assert.equal(calc("round(0.843587176822272 * 1000, 0)"), 844);
  assert.equal(calc("round(10, 0) + round(20,0)"), 30);
  assert.equal(calc("round(1622.980625, -1)"), 1620, "negative places round to tens");
  assert.equal(calc("round(-2.675, 2)"), -2.68);
  // A bracketed group inside the arguments is an expression again, separators and all.
  assert.equal(calc("round((1,250 * 3), 0)"), 3750);
});

test("a thousands separator sits before exactly three digits; any other comma is refused, not read through", () => {
  assert.equal(calc("1,250,000 / 4"), 312500);
  assert.equal(calc("2,644.05 + 40.00"), 2684.05);
  assert.throws(() => calc("1,5 + 2"), /unexpected ","/, "was 17");
  assert.throws(() => calc("12,5 * 2"), /unexpected ","/, "was 250");
  assert.throws(() => calc("12,34"), /unexpected ","/);
  assert.throws(() => calc("1234,567"), /unexpected ","/);
});

test("a function called with the wrong number of arguments, or round with places that are not, is refused by name", () => {
  assert.throws(() => calc("ceil(7,1)"), /ceil\(\) takes 1 argument, not 2/, "was 71");
  assert.throws(() => calc("round(1,2,3)"), /round\(\) takes 1 or 2 arguments, not 3/, "was 123");
  assert.throws(() => calc("round(1,250 * 3, 0)"), /round\(\) takes 1 or 2 arguments, not 3 — inside a function a comma separates arguments/);
  assert.throws(() => calc("round(1,234.56)"), /never thousands.*write the number without separators: 1234\.56/, "the separator is the news, not the places it was read as");
  assert.throws(() => calc("round(2.5, 1.5)"), /whole number of places/);
  assert.throws(() => calc("0.3048 ** 3"), /unexpected "\*\*".*no power operator: multiply it out/);
  assert.throws(() => calc("0.3048^3"), /unexpected "\^".*no power operator/);
});

test("the whole-number guard of ceil, floor and round holds at any size, and a value comes back at full precision", () => {
  // Each product is a whole number (or an exact half) that the float arithmetic lands a hair off.
  assert.equal(calc("floor(601.92 * 200.0)"), 120384, "the float product is 120383.99999999999");
  assert.equal(calc("ceil(132.80 * 885.0)"), 117528);
  assert.equal(calc("ceil(645.00 * 396.6)"), 255807);
  assert.equal(calc("round(262212.785, 2)"), 262212.79, "half up past a quarter of a million too");
  assert.equal(calc("ceil(71.001)"), 72, "a real remainder still counts");
  assert.equal(calc("floor(119999.999)"), 119999);
  // A result pasted into the next expression is the same number.
  assert.equal(calc("100000/3"), 33333.333333333336);
  assert.equal(calc("floor(33333.333333333336 * 3)"), 100000);
  assert.equal(calc("24 * 10.15"), 243.60000000000002);
  assert.match(calcTool.description, /in double precision/, "which is what the tool tells the model, not \"exactly\"");
  assert.doesNotMatch(calcTool.description, /exactly/);
});

test("the allowance is a few units in the last place and never half a unit: a whole number is itself at any size", () => {
  // It was 1e-12 of the value — a whole unit at 1e12, half of one from 5e11 (and from 5e9 at two places).
  assert.equal(calc("floor(1000000000000)"), 1000000000000, "was 1000000000001");
  assert.equal(calc("ceil(4 * 1000000000000)"), 4000000000000, "was 3999999999996");
  assert.equal(calc("round(5000000000.25, 2)"), 5000000000.25, "was 5000000000.26");
  assert.equal(calc("round(600000.123456, 6)"), 600000.123456, "was 600000.123457");
  assert.equal(calc("round(14526783999.999996, 2)"), 14526784000, "the size of a saved convert4 call; was 14526784000.01");
  assert.equal(calc("floor(14526784000 * 100)"), 1452678400000, "was 1452678400001");
  for (let k = 0; k <= 15; k++) for (const n of [10 ** k - 1, 10 ** k, 10 ** k + 1, 5 * 10 ** k].filter((v) => v > 0)) for (const f of ["floor", "ceil", "round", "abs"]) {
    assert.equal(calc(`${f}(${n})`), n, `${f}(${n})`);
    if (f !== "abs") assert.equal(calc(`${f}(-${n})`), -n, `${f}(-${n})`);
  }
  assert.equal(calc("floor(9007199254740991)"), 9007199254740991);
  assert.equal(calc("round(123456789012.345, 3)"), 123456789012.345);
  // A real remainder counts past a billion too …
  assert.equal(calc("ceil(1000000000.0005)"), 1000000001, "was 1000000000");
  assert.equal(calc("floor(1000000000.9995)"), 1000000000, "was 1000000001");
  assert.equal(calc("round(1234567890.124, 2)"), 1234567890.12, "was 1234567890.13");
  assert.equal(calc("round(1000000000000.5)"), 1000000000001);
  assert.equal(calc("floor(4503599627370495.5)"), 4503599627370495, "the last half a double holds");
  // … and the noise the allowance is for is still absorbed, at the sizes it was written for and above.
  assert.equal(calc("floor(601.92 * 200)"), 120384);
  assert.equal(calc("round(1.005, 2)"), 1.01);
  assert.equal(calc("round(2.675, 2)"), 2.68);
  assert.equal(calc("floor(0.1 * 3 * 10000000000)"), 3000000000, "the float product is 3000000000.0000005");
  assert.equal(calc("ceil(1.1 * 1.1 * 100000000000)"), 121000000000, "the float product is 121000000000.00002");
});

test("a thousands comma inside round() is refused with what to write, never read as the number of places", () => {
  // round(48, 000 / 7) is round(48, 0): the answer came back as 48, a hundredth of the number meant.
  assert.throws(() => calc("round(48,000 / 7)"), /round\(\) was given "48,000" — inside a function a comma separates arguments, never thousands, so write the number without separators: 48000/, "was 48");
  assert.throws(() => calc("round(3,000)"), /never thousands.*without separators: 3000/, "was 3");
  assert.throws(() => calc("Math.round(1,250 * 3)"), /without separators: 1250/, "was 1");
  assert.throws(() => calc("round(12,345.678)"), /without separators: 12345\.678/);
  assert.throws(() => calc("ceil(round(48,000 / 7) / 10)"), /without separators: 48000/, "inside another call too");
  assert.throws(() => calc("round(22 * 14,000)"), /without separators: 14000/);
  assert.throws(() => calc("round(1250/3,200)"), /without separators: 3200/);
  assert.throws(() => calc("round(1234,000)"), /without separators: 1234000/, "was 1234");
  // No digits for the separator to follow: still three digits where the places go, and said in general.
  assert.throws(() => calc("round((2 + 3),000)"), /was given ",000" — .* never thousands, so write the number without separators \(1250, not 1,250\) and the places as a whole number from -15 to 15/, "was 5");
  assert.throws(() => calc("round(1.5,100)"), /was given ",100" — .* places as a whole number from -15 to 15/);
  // The other functions already say so by their argument count.
  assert.throws(() => calc("ceil(48,000 / 7)"), /ceil\(\) takes 1 argument, not 2 — inside a function a comma separates arguments/);
  assert.throws(() => calc("round(1,250,000 / 7)"), /takes 1 or 2 arguments, not 3/);
  // Places written as places are places.
  assert.equal(calc("round(48000 / 7)"), 6857);
  assert.equal(calc("round(48000 / 7, 0)"), 6857);
  assert.equal(calc("round(48000 / 7,2)"), 6857.14);
  assert.equal(calc("round(1250/3,2)"), 416.67);
  assert.equal(calc("round(1622.980625,-1)"), 1620);
  assert.equal(calc("round(3.14159,15)"), 3.14159);
  assert.equal(calc("round((48,000 / 7))"), 6857, "a bracketed group is an expression again, separators and all");
});

test("the calc tool's description is these bytes, in the tool modes of these families: a change moves their renderings and is declared", async () => {
  // The description is sent to the model with every tool-mode trial of a task that carries the
  // tool, so a reworded one is a different prompt for the same seed. It changed once without a
  // word ("exactly" became "in double precision", which is what the tool does): change it here
  // on purpose, and say in the changelog which tasks' tool modes moved.
  assert.equal(calcTool.description, "Evaluate one arithmetic expression in double precision — integers and decimals with + - * / % and parentheses, and ceil(x), floor(x), round(x, places), abs(x) for rounding. Returns { expression, result }. Use it for every calculation instead of arithmetic in your head.");
  assert.deepEqual(calcTool.parameters, { type: "object", properties: { expression: { type: "string", description: "e.g. (120 + 35) * 4 - 18, or round(2839.0588, 0), or ceil(70.44)" } }, required: ["expression"] });
  const { readdirSync, readFileSync } = await import("node:fs");
  const dir = new URL("../src/tasks/", import.meta.url);
  const carriers = readdirSync(dir).filter((f) => f.endsWith(".js") && /\bcalcTool\b/.test(readFileSync(new URL(f, dir), "utf8"))).sort();
  assert.deepEqual(carriers, ["convert.js", "extract.js", "public.js", "wordmath.js"], "wordmath (every level), convert2–4, extract2–4 and the gsm8k anchor");
});
