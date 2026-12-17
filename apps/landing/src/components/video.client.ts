function setupPlayer(film: HTMLElement) {
  const dialog = film.closest("dialog");
  const start = dialog
    ? document.querySelector<HTMLButtonElement>("#watch")
    : film.querySelector<HTMLButtonElement>(".start");
  const poster = film.querySelector<HTMLElement>(".poster");
  const video = film.querySelector("video");
  const error = film.querySelector<HTMLElement>(".error");
  const end = film.querySelector<HTMLElement>(".end");
  if (!start || !video || !error || !end) return;

  const show = (panel: HTMLElement) => {
    if (poster) poster.hidden = true;
    // Keep the last frame behind Replay, with no second set of controls.
    video.hidden = panel === error;
    video.inert = panel === end;
    video.controls = panel === video;
    error.hidden = panel !== error;
    end.hidden = panel !== end;
    (panel.querySelector("button") ?? panel).focus({ preventScroll: true });
  };

  const unavailable = () => {
    if (video.hidden || (dialog && !dialog.open)) return;
    video.pause();
    show(error);
  };

  const loadCaptions = (src: string) => {
    let track = video.querySelector("track");
    if (!track) return;
    if (track.readyState === HTMLTrackElement.ERROR) {
      // WebKit won't fetch the same URL again on a failed track.
      const fresh = track.cloneNode(false) as HTMLTrackElement;
      fresh.removeAttribute("src");
      track.replaceWith(fresh);
      track = fresh;
    }
    // Reassigning an already loaded URL on MP4 retry leaves WebKit waiting
    // for captions at the first frame, even when the video is fully buffered.
    if (track.getAttribute("src") === src) return;
    if (!track.hasAttribute("src")) track.track.mode = "showing";
    track.addEventListener("error", unavailable);
    track.src = src;
  };

  const play = () => {
    if (dialog && !dialog.open) dialog.showModal();
    // Landing has an explicit theme switch. Docs follow the system. Select
    // the whole cut at play time, without fetching either version on load.
    const theme =
      document.documentElement.dataset.theme ??
      (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
    const dir = theme === "dark" ? video.dataset.dark : video.dataset.light;
    const src = `${dir}/video.mp4`;
    show(video);
    loadCaptions(`${dir}/captions.en.vtt`);
    if (video.getAttribute("src") === src && !video.error) {
      // Reassigning a finished source can stall replay in WebKit. Rewind
      // the loaded cut and preserve the viewer's caption preference.
      video.currentTime = 0;
    } else {
      video.poster = `${dir}/poster.png`;
      video.src = src;
    }
    video.play().catch((reason) => {
      // Closing while media is loading interrupts the pending play promise.
      if (reason.name !== "AbortError") unavailable();
    });
  };

  start.addEventListener("click", play);
  error.querySelector("button")?.addEventListener("click", play);
  end.querySelector("button")?.addEventListener("click", play);
  // In native fullscreen only the browser's controls are reachable.
  const finish = () => {
    if (video.ended && document.fullscreenElement !== video) show(end);
  };
  video.addEventListener("ended", finish);
  video.addEventListener("fullscreenchange", finish);
  video.addEventListener("error", unavailable);

  if (dialog) {
    const close = () => {
      video.pause();
      dialog.close();
      start.focus({ preventScroll: true });
    };
    dialog.querySelector(".dismiss")?.addEventListener("click", close);
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      close();
    });
    dialog.addEventListener("click", (event) => {
      if (
        event.target === dialog &&
        event.clientY < dialog.getBoundingClientRect().top
      )
        close();
    });
  }
}

for (const film of document.querySelectorAll<HTMLElement>(".film")) {
  setupPlayer(film);
}
