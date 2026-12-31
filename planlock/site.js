// Mounts the assistant inside the existing page. Load it with:
//   <script type="module" src="site.js"></script>
// The page needs the mount markup from assistant-section.html.
// The page object, which reviewDetails() below uses for its read-only check.
import { App } from "./app.js";

/**
 * Boots the browser runtime in the page's assistant section.
 *
 * It points the runtime at this folder, so the manifest, network and actions load from
 * the same place as the page. Before each irreversible action, it shows its own
 * confirmation dialog, written for the visitor.
 */
export class AssistantMount {
  /**
   * The first chat message once the visitor has a key: what the assistant can do here.
   */
  static GREETING = "Tell me your plan, such as: a movie for 2 on Saturday evening, dinner before it and a ride home. I find it across sites, apply your best offers, hold everything, and book it all or nothing once you approve.";

  /**
   * The confirmation dialog's words for each irreversible action. Name each button after
   * what it does, so that "Cancel" never has two meanings. With no irreversible action,
   * leave this empty.
   */
  static DIALOGS = {
    confirm_plan: {
      title: "Book the whole plan?",
      sentence: "PlanLock will book every item below at its held price, all or nothing.",
      confirm: "Book everything",
      decline: "Don't book",
    },
  };

  /**
   * Boot the runtime and report the result in the status line.
   *
   * :return: The runtime engine, or null when boot failed.
   */
  static async start() {
    const status = document.querySelector("#assistant-status");
    const siteBase = new URL("./", import.meta.url).href;
    try {
      // Load the runtime here, so a missing or broken runtime is reported too.
      const { boot } = await import("./runtime/index.js");
      const booted = await boot("#agent-app", {
        originUrl: siteBase,
        sandboxWorkerUrl: new URL("runtime/sandbox-worker.js", siteBase).href,
      });
      AssistantMount.engine = booted.engine;
      AssistantMount.defaultReview = booted.engine.onActionConfirm;
      booted.engine.onActionConfirm = AssistantMount.review;
      AssistantMount.defaultConsent = booted.engine.onConsent;
      booted.engine.onConsent = AssistantMount.consent;
      booted.engine.trace.addEventListener("event", (e) => AssistantMount.onTrace(e.detail));
      const needsKey = AssistantMount.needsKey(booted.engine);
      status.textContent = needsKey
        ? "Assistant needs your AI provider key. Add it in AI model settings below."
        : "Assistant connected to this page.";
      if (!needsKey) {
        AssistantMount.greet();
      }
      return booted.engine;
    } catch (error) {
      // The page must keep working without the assistant.
      status.textContent = "The assistant could not load. You can still use the page directly.";
      console.error("Assistant startup failed", error);
      return null;
    }
  }

  /**
   * Tell whether the chat needs the visitor's key before it can answer. This is the same
   * test as the runtime's "API key required" badge in runtime/ui.js.
   *
   * :param engine: The runtime's engine.
   * :return: True when the site uses a real model, does not pay for it, and has no key.
   */
  static needsKey(engine) {
    return !engine.mockLLM
      && !engine.publisherFundedLLM
      && (!engine.byokKey || engine.byokKey === "demo");
  }

  /**
   * Replace the runtime's general first chat message with GREETING. "New chat" keeps the
   * first message, so the greeting stays for the whole visit.
   */
  static greet() {
    const first = document.querySelector("#ns-msgs .ns-msg.bot");
    if (first) {
      first.textContent = AssistantMount.GREETING;
    }
  }

  /**
   * Ask the visitor to confirm actions before they run. One of this page's actions listed
   * in DIALOGS gets this page's dialog. Anything else, such as a partner site's action,
   * gets the runtime's own dialog.
   *
   * :param items: The actions waiting for confirmation, each with action, origin, effect
   *   and arguments.
   * :return: True when the visitor confirms.
   * :raises Error: The site's reason, when its own check refuses the action, or when a
   *   chat form bundles one of this page's DIALOGS actions with other actions.
   */
  static async review(items) {
    let confirmed = false;
    const pageOrigin = new URL(document.URL).origin;
    // This page's dialog shows one action with its details and runs the site's own check.
    // A chat form that bundles such an action with others would skip both, so nothing
    // runs.
    if (items.length > 1) {
      for (const item of items) {
        if (item.origin === pageOrigin && Object.hasOwn(AssistantMount.DIALOGS, item.action)) {
          throw new Error(`Nothing ran. "${AssistantMount.DIALOGS[item.action].confirm}" needs its own confirmation, so ask the assistant to do that on its own.`);
        }
      }
    }
    // A partner's action can have the same name as one of this page's. It gets the
    // runtime's dialog, which names the partner's origin, and this page's check never runs.
    const own = items.length === 1 && items[0].origin === pageOrigin;
    if (own && Object.hasOwn(AssistantMount.DIALOGS, items[0].action)) {
      const content = AssistantMount.dialogContent(items[0]);
      if (content.refusal) {
        // A dialog would offer a button that cannot work. The runtime runs nothing
        // and gives the agent this reason as an "Error from tool" message.
        throw new Error(content.refusal);
      }
      confirmed = await new Promise(AssistantMount.openDialog.bind(null, content));
    } else {
      confirmed = await AssistantMount.defaultReview(items);
    }
    AssistantMount.keepFocusInChat();
    return confirmed;
  }

  /**
   * Ask the visitor, with the runtime's consent card, whether to contact a partner site.
   * Focus the card while it waits, then put focus back in the chat.
   *
   * :param info: What the card shows, such as the partner's label and host and the request.
   * :return: The card's answer, unchanged: "allow", "always" or "decline". The runtime
   *   allows the call when this returns nothing.
   */
  static async consent(info) {
    // defaultConsent() adds the card at once. The card has no role, and the stylesheet
    // hides the status line while it waits, so name the card and focus its title.
    const answer = AssistantMount.defaultConsent(info);
    AssistantMount.decorateConsentCard(info);
    AssistantMount.focusConsentCard();
    const decision = await answer;
    // Answering the card removes its buttons, so focus may fall to the page body.
    AssistantMount.keepFocusInChat();
    return decision;
  }

  /**
   * Name the newest consent card after its title, for screen readers. Move focus to that
   * title when focus is in the chat or on the page body, not from the page's own form.
   */
  static focusConsentCard() {
    const cards = document.querySelectorAll("#ns-msgs .ns-consent");
    const card = cards[cards.length - 1];
    const title = card ? card.querySelector(".ns-consent-title") : null;
    if (!title) {
      return;
    }
    card.setAttribute("role", "group");
    card.setAttribute("aria-label", title.textContent);
    // A visitor typing in the page's own form keeps focus, and their keystrokes.
    const active = document.activeElement;
    if (active && active !== document.body && !active.closest("#agent-app")) {
      return;
    }
    // tabIndex -1 lets the title take focus. Enter cannot activate a title, so a stray
    // Enter answers nothing.
    title.tabIndex = -1;
    title.focus();
  }

  /**
   * Work out what the dialog says for one action: its words from DIALOGS, the readable
   * details and the exact call. This is plain data, so tests can check it.
   *
   * :param item: An action waiting for confirmation, with action, origin, effect and
   *   arguments.
   * :return: The title, sentence, button labels, details, exact call text and the
   *   site's refusal, if any.
   */
  static dialogContent(item) {
    let details = {};
    try {
      details = AssistantMount.reviewDetails(item.action, item.arguments) || {};
    } catch (error) {
      // The dialog then opens the exact call, and the visitor decides.
      console.error("Could not add details to the confirmation dialog", error);
    }
    return {
      ...AssistantMount.DIALOGS[item.action],
      details: details,
      refusal: details.refusal,
      exact: `${item.action} on ${item.origin} (${item.effect})\n${JSON.stringify(item.arguments, null, 2)}`,
    };
  }

  /**
   * Give the readable details of one irreversible action, such as items, total, name,
   * email and what undoing it would cost, from the page's own read-only operations, so
   * no rule is copied here. When the operation's own check refuses the call, return
   * {refusal: reason}, and review() opens no dialog.
   *
   * :param action: The action name.
   * :param args: The action's arguments.
   * :return: Details by label, {refusal: reason}, or {} when the action has none.
   */
  static reviewDetails(action, args) {
    if (action === "confirm_plan") {
      const check = App.page.checkConfirm(args);
      if (!check.ok) {
        return { refusal: check.reason };
      }
      return App.page.reviewDetails(check);
    }
    return {};
  }

  /**
   * Open the confirmation dialog: a question, a plain sentence, the readable details,
   * the exact call under "Technical details", and two buttons.
   *
   * :param content: What the dialog says, from dialogContent().
   * :param resolve: Receives true when the visitor confirms, and false otherwise.
   */
  static openDialog(content, resolve) {
    const dialog = document.createElement("dialog");
    dialog.className = "assistant-review";
    dialog.setAttribute("aria-labelledby", "assistant-review-title");
    const heading = document.createElement("h2");
    heading.id = "assistant-review-title";
    heading.textContent = content.title;
    // Start on the heading, which Enter cannot activate, so a stray Enter confirms nothing.
    heading.tabIndex = -1;
    heading.autofocus = true;
    const sentence = document.createElement("p");
    sentence.textContent = content.sentence;
    dialog.append(heading, sentence);
    const exact = document.createElement("details");
    const exactLabel = document.createElement("summary");
    exactLabel.textContent = "Technical details";
    const exactText = document.createElement("pre");
    exactText.textContent = content.exact;
    exact.append(exactLabel, exactText);
    const entries = Object.entries(content.details);
    if (entries.length) {
      const list = document.createElement("dl");
      for (const [label, value] of entries) {
        const term = document.createElement("dt");
        term.textContent = label;
        const description = document.createElement("dd");
        description.textContent = String(value);
        list.append(term, description);
      }
      dialog.append(list);
    } else {
      // Without readable details, open the exact call, so the visitor still sees it.
      exact.open = true;
    }
    const confirmButton = document.createElement("button");
    confirmButton.textContent = content.confirm;
    confirmButton.addEventListener("click", dialog.close.bind(dialog, "confirm"));
    const declineButton = document.createElement("button");
    declineButton.className = "assistant-decline";
    declineButton.textContent = content.decline;
    declineButton.addEventListener("click", dialog.close.bind(dialog, "decline"));
    // Escape also closes the dialog, without "confirm".
    dialog.addEventListener("close", AssistantMount.finishDialog.bind(null, dialog, resolve));
    dialog.append(exact, confirmButton, declineButton);
    document.body.append(dialog);
    dialog.showModal();
  }

  /**
   * Remove the closed dialog and report the visitor's choice.
   *
   * :param dialog: The dialog that just closed.
   * :param resolve: Receives true when the visitor pressed the confirm button.
   */
  static finishDialog(dialog, resolve) {
    dialog.remove();
    resolve(dialog.returnValue === "confirm");
  }

  /**
   * Put focus back in the chat input when a dialog or the consent card left it on the
   * page body. A chat form disables its controls when it is sent, so focus can fall to
   * the body, and the next Tab would start at the top of the page.
   */
  static keepFocusInChat() {
    if (document.activeElement === document.body || document.activeElement === null) {
      document.querySelector("#ns-input")?.focus();
    }
  }

  /**
   * A partner site by its host, from PlanLock's list of sites: name and category icon.
   */
  static partner(host) {
    const ICONS = { movie: "🎬", concert: "🎤", sport: "🏏", dining: "🍽️", ride: "🚕", train: "🚆", flight: "✈️" };
    const site = App.page.sites.find((s) => { try { return new URL(s.origin).host === host; } catch { return false; } });
    return { name: site?.name || host, icon: ICONS[site?.categories?.[0]] || "🤖" };
  }

  /**
   * The two agents and the link between them, as shown on the consent and handshake cards.
   */
  static linkRow(host, state) {
    const p = AssistantMount.partner(host);
    const row = document.createElement("div");
    row.className = `pl-link-row ${state}`;
    row.innerHTML = `<span class="pl-agent"><span class="pl-avatar me">🧭</span><span>PlanLock</span></span>`
      + `<span class="pl-wire" aria-hidden="true"><i></i><i></i><i></i></span>`
      + `<span class="pl-agent"><span class="pl-avatar"></span><span class="pl-pname"></span></span>`;
    row.querySelector(".pl-avatar:not(.me)").textContent = p.icon;
    row.querySelector(".pl-pname").textContent = p.name;
    return row;
  }

  /**
   * Add the two agents to the runtime's consent card, so the visitor sees who would talk
   * to whom before allowing it.
   */
  static decorateConsentCard(info) {
    const cards = document.querySelectorAll("#ns-msgs .ns-consent");
    const card = cards[cards.length - 1];
    if (!card || card.querySelector(".pl-link-row")) return;
    card.classList.add("pl-consent");
    card.prepend(AssistantMount.linkRow(info.peerOrigin, "asking"));
  }

  /**
   * Show agent-to-agent calls in the chat as they happen: a handshake card while PlanLock's
   * assistant asks a partner site's assistant, then whether and how fast it answered.
   */
  static onTrace(ev) {
    if (ev.kind !== "remote_call") return;
    const msgs = document.querySelector("#ns-msgs");
    if (!msgs) return;
    if (ev.phase === "start") {
      const p = AssistantMount.partner(ev.peerOrigin);
      const card = document.createElement("div");
      card.className = "ns-msg bot pl-link";
      card.dataset.span = ev.id;
      card.setAttribute("role", "status");
      card.append(AssistantMount.linkRow(ev.peerOrigin, "live"));
      const caption = document.createElement("div");
      caption.className = "pl-link-caption";
      caption.textContent = `Asking ${p.name}'s assistant…`;
      card.append(caption);
      const asked = ev.requestPayload?.user_message?.text;
      if (asked) {
        const q = document.createElement("div");
        q.className = "pl-link-q";
        q.textContent = `“${asked.slice(0, 140)}”`;
        card.append(q);
      }
      // Keep the runtime's "working" line last, so the card reads as part of this turn.
      const status = msgs.querySelector(".ns-turn-status");
      status ? msgs.insertBefore(card, status) : msgs.append(card);
      msgs.scrollTop = msgs.scrollHeight;
    } else if (ev.phase === "end") {
      const card = msgs.querySelector(`.pl-link[data-span="${ev.id}"]`);
      if (!card) return;
      const ok = ev.status !== "error";
      const p = AssistantMount.partner(ev.peerOrigin);
      card.querySelector(".pl-link-row").className = `pl-link-row ${ok ? "done" : "failed"}`;
      card.querySelector(".pl-link-caption").textContent = ok
        ? `✓ ${p.name} answered in ${((ev.durationMs || 0) / 1000).toFixed(1)} s`
        : `${p.name} could not answer this time.`;
    }
  }

  /**
   * When the visitor finishes paying, ask in the chat whether to book everything, with the
   * hold timer. This card is the page's own message, not the model's: it costs no tokens
   * and appears even while the model is busy. Booking still opens the review dialog.
   * Without a mounted chat, it points the visitor at the plan instead.
   *
   * :param summary: The plan summary that became ready.
   */
  static readyCard(summary) {
    const msgs = document.querySelector("#ns-msgs");
    if (!msgs) {
      document.querySelector("#plan-h")?.scrollIntoView({ behavior: "smooth" });
      document.querySelector("#confirm-all input")?.focus();
      return;
    }
    msgs.querySelectorAll(".pl-ready").forEach((old) => old.remove());
    const rupees = (n) => `₹${Number(n).toLocaleString("en-IN")}`;
    const make = (tag, cls, text) => Object.assign(document.createElement(tag), { className: cls || "", textContent: text || "" });
    const card = make("div", "ns-msg bot pl-ready");
    card.setAttribute("role", "group");
    card.setAttribute("aria-label", "Ready to book");
    const list = make("ul", "pl-ready-items");
    for (const i of summary.items) {
      list.append(make("li", "", `${i.qty} × ${i.title} · ${i.site} · ${rupees(i.price.total)}${i.payment?.status === "authorized" ? " · paid ✓" : ""}`));
    }
    const timer = make("div", "pl-ready-timer");
    const name = Object.assign(make("input", ""), { placeholder: "Name for the bookings", value: localStorage.getItem("planlock.name") || "", autocomplete: "name" });
    name.setAttribute("aria-label", "Name for the bookings");
    const book = make("button", "pl-ready-book", `Book everything · ${rupees(summary.total)}`);
    const later = make("button", "pl-ready-later", "Not yet");
    const row = make("div", "pl-ready-row");
    row.append(name, book, later);
    card.append(make("div", "pl-ready-title", "✓ Payment done. Everything in your plan is held."), list, timer,
      make("div", "pl-ready-q", "Shall I book everything now?"), row);
    msgs.append(card);
    msgs.scrollTop = msgs.scrollHeight;
    card.scrollIntoView({ behavior: "smooth", block: "nearest" });
    name.value ? book.focus() : name.focus();

    const finish = (text) => {
      clearInterval(tick);
      row.replaceWith(make("div", "pl-ready-done", text));
      timer.remove();
    };
    const update = () => {
      const left = App.page.holdSecondsLeft();
      if (!card.isConnected) return clearInterval(tick);
      if (!left) return finish("The holds have ended. Ask me to hold the plan again.");
      timer.textContent = `⏱ Held for ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")} more`;
      timer.classList.toggle("urgent", left < 60);
    };
    const tick = setInterval(update, 1000);
    update();
    book.addEventListener("click", async () => {
      book.disabled = true;
      const r = await App.page.bookFromPage(name.value);
      if (r.ok) finish(`🎉 Booked: ${r.bookings.map((b) => `${b.title} (${b.code})`).join(", ")}. Guardian is watching them.`);
      else if (!r.declined && !r.field && !App.page.holdSecondsLeft()) finish(r.reason);
      else book.disabled = false;
    });
    later.addEventListener("click", () => finish("Okay. Book from the plan, or tell me, before the holds end."));
  }
}

// Boot only in a browser. Node tests import this file to check the dialog's words.
if (typeof window !== "undefined") {
  window.addEventListener("planlock:ready", (e) => AssistantMount.readyCard(e.detail));
  await AssistantMount.start();
}
