// Reads what the assistant prepared and changed in the flow's business (output.ai.business) from the lane's read-only SQL into output.state: proposals with their steps and drafts, threads, messages, reminders, memories, conversations, bookings, add-ons and visit notes, and today, the count Today lists. With UNTIL, a condition on output.state, it reads again for up to 90 seconds until the condition holds, running the business's playbooks between reads when PREPARE is set. output.draft(proposal) is a proposal's text, output.pattern(text) a pattern that matches the text exactly and output.words(text) its opening run of plain ASCII, at most 60 characters, which Mailpit's search matches as sent.
if (typeof CONTROL_URL === "undefined")
    throw new Error("CONTROL_URL is not set: run the flows through the native lane");
output.draft = function (proposal) {
    var texts = ((proposal && proposal.steps) || [])
        .map(function (step) {
            return (step.body || {}).body;
        })
        .filter(function (text) {
            return typeof text === "string";
        });
    return texts.length > 0 ? texts[0] : null;
};
output.pattern = function (text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
};
output.words = function (text) {
    // Mailpit's snippet holds only the start of a text, so a long one is matched by its opening
    return text.replace(/[^\x20-\x7e][\s\S]*$/, "").slice(0, 60);
};
function read() {
    var sent = http.post(CONTROL_URL + "/assistant", { body: output.ai.business });
    if (sent.status !== 200) throw new Error("the lane refused assistant: " + sent.body);
    return json(sent.body);
}
function holds() {
    return typeof UNTIL === "undefined" || eval(UNTIL) === true;
}
output.state = read();
var deadline = Date.now() + 90000;
while (!holds()) {
    if (Date.now() > deadline)
        throw new Error("after 90 seconds the assistant's state still fails: " + UNTIL);
    if (typeof PREPARE !== "undefined") {
        var ran = http.post(CONTROL_URL + "/playbooks", { body: output.ai.business });
        if (ran.status !== 200) throw new Error("the lane refused playbooks: " + ran.body);
    }
    output.state = read();
}
