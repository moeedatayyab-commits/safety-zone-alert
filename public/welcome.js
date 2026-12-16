/**
 * Welcome page controller (/)
 */

(() => {
  "use strict";

  const { $, initPage, setGuest, isLoggedIn } = window.SZCommon;

  initPage("index").then((ctx) => {
    if (ctx.redirected) return;

    const btnGuest = $("btn-continue-guest");
    if (btnGuest) {
      btnGuest.addEventListener("click", () => {
        setGuest(true);
        window.location.href = "/app";
      });
    }

    const signedInNote = $("welcome-signed-in-note");
    if (signedInNote && isLoggedIn()) {
      signedInNote.hidden = false;
    }
  });
})();
