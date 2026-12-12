import type { QuestionData } from "@stigmergy-dev/protocol";
import { describe, expect, it } from "vitest";
import {
  canSubmit,
  emptyPick,
  isAnswered,
  questionAnswers,
  settledQuestionText,
  toggleOption,
  typeAnswer,
  unanswered,
} from "../src/lib/question.ts";

// A questionnaire's answers are the one thing a phone has to get exactly right: the harness reads
// them back by index, so a wrong index picks a different option than the operator tapped. These are
// the rules the card reads, held here so the shapes are covered without a browser.

const ROUTE: QuestionData = {
  question: "Which way?",
  header: "Route",
  options: [{ label: "Through the hub" }, { label: "Straight down" }],
};

const NOTES: QuestionData = {
  question: "Anything to add?",
  header: "Notes",
  multiSelect: true,
  options: [{ label: "One" }, { label: "Two" }, { label: "Three" }],
};

describe("picking an option", () => {
  it("replaces the choice on a single-select question, and clears the row tapped twice", () => {
    const first = toggleOption(ROUTE, emptyPick(), 0);
    expect(first.choices).toEqual([0]);
    const second = toggleOption(ROUTE, first, 1);
    expect(second.choices).toEqual([1]);
    expect(toggleOption(ROUTE, second, 1).choices).toEqual([]);
  });

  it("toggles each row on a multi-select question and keeps the order they were tapped", () => {
    const one = toggleOption(NOTES, emptyPick(), 2);
    const two = toggleOption(NOTES, one, 0);
    expect(two.choices).toEqual([2, 0]);
    expect(toggleOption(NOTES, two, 2).choices).toEqual([0]);
  });

  it("leaves the typed answer alone on a multi-select question and clears it on a tap", () => {
    const typed = { choices: [], text: "something of my own" };
    expect(toggleOption(NOTES, typed, 1)).toEqual({ choices: [1], text: "" });
  });
});

describe("what counts as an answer", () => {
  it("is a chosen option or typed text, never blank text", () => {
    expect(isAnswered(emptyPick())).toBe(false);
    expect(isAnswered({ choices: [], text: "   " })).toBe(false);
    expect(isAnswered({ choices: [1], text: "" })).toBe(true);
    expect(isAnswered({ choices: [], text: "typed" })).toBe(true);
  });

  it("holds the card until every question has one", () => {
    const questions = [ROUTE, NOTES];
    expect(canSubmit(questions, [emptyPick(), emptyPick()])).toBe(false);
    expect(unanswered(questions, [toggleOption(ROUTE, emptyPick(), 0), emptyPick()])).toBe(1);
    const ready = [toggleOption(ROUTE, emptyPick(), 0), { choices: [], text: "no notes" }];
    expect(unanswered(questions, ready)).toBe(0);
    expect(canSubmit(questions, ready)).toBe(true);
  });

  it("is not sendable when the card carried no questions at all", () => {
    expect(canSubmit([], [])).toBe(false);
  });
});

describe("the answers a command carries", () => {
  it("names each question by index, in the card's order", () => {
    const answers = questionAnswers(
      [ROUTE, NOTES],
      [toggleOption(ROUTE, emptyPick(), 1), { choices: [], text: "no notes" }],
    );
    expect(answers).toEqual([
      { questionIndex: 0, optionIndexes: [1] },
      { questionIndex: 1, text: "no notes" },
    ]);
  });

  it("replaces the options already picked, because a question is options or words", () => {
    // Choosing "Type something." settles a question with the words: the row it overrides goes, so
    // the card and the command say the same thing. A harness with one field per question would
    // otherwise drop whichever it did not keep.
    const picked = toggleOption(ROUTE, emptyPick(), 0);
    expect(picked.choices).toEqual([0]);
    expect(typeAnswer(" neither, actually ")).toEqual({ choices: [], text: " neither, actually " });
    expect(questionAnswers([ROUTE], [typeAnswer("neither")])).toEqual([
      { questionIndex: 0, text: "neither" },
    ]);
  });

  it("sends the multi-select indexes distinct and ascending, whatever order they were tapped", () => {
    let pick = toggleOption(NOTES, emptyPick(), 2);
    pick = toggleOption(NOTES, pick, 0);
    expect(questionAnswers([NOTES], [pick])).toEqual([{ questionIndex: 0, optionIndexes: [0, 2] }]);
    // Taps make a set; a pick that somehow held a repeat still sends each index once.
    expect(questionAnswers([NOTES], [{ choices: [2, 2, 0], text: "" }])).toEqual([
      { questionIndex: 0, optionIndexes: [0, 2] },
    ]);
  });
});

describe("a settled card", () => {
  it("repeats the harness's word rather than guessing a choice", () => {
    expect(settledQuestionText("allow")).toBe("Answered.");
    expect(settledQuestionText("deny")).toBe("Closed without an answer.");
    expect(settledQuestionText("cancelled")).toBe("Closed without an answer.");
    // A harness this build has not met says its own word, and the card passes it on.
    expect(settledQuestionText("something-else")).toBe("Closed: something-else.");
    // Closed with no verdict in the log at all.
    expect(settledQuestionText(undefined)).toBe("Closed.");
  });
});
