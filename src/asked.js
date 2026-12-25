// asked.js — short prints of what a model was shown, for the parts of it a row does not keep whole.
//
// A row keeps the prompt and the system prompt as they were sent, and that is most of the question.
// It does not keep the tool list it was sent beside them, nor the text the webserver held for the
// trial (a needle log, an extract document), so a changed tool description or document layout would
// leave no trace. The row keeps a print of each: enough to say later that two rows were shown the
// same thing (`askedOf` in reference.js), and no more. Node-free: the runner imports it.

import { fnv1a } from "./tasks/gen.js";

/** A text as seven characters (32 bits): two different texts share one by chance about once in four billion. */
export const printOf = (text) => fnv1a(text).toString(36).padStart(7, "0");

/** The tools as a model is told of them, one "name:print" each: the description and the parameters, never the code. */
export const toolPrints = (tools) => (tools ?? []).map((t) => `${t.name}:${printOf(JSON.stringify([t.description ?? "", t.parameters ?? null]))}`);
