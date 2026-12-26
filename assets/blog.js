(function () {
  function trackEv(name, data) {
    if (window.analytics && typeof window.analytics.track === "function") {
      window.analytics.track(name, data);
    }
  }

  /* 1. Copy code buttons */
  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text);
    }
    return new Promise(function (resolve, reject) {
      var ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      try {
        document.execCommand("copy") ? resolve() : reject(new Error("copy failed"));
      } catch (e) {
        reject(e);
      } finally {
        document.body.removeChild(ta);
      }
    });
  }

  document.querySelectorAll("[data-copy-code]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      var block = btn.closest(".code-block");
      if (!block) return;
      var codeEl = block.querySelector("pre code");
      if (!codeEl) return;
      var raw = codeEl.getAttribute("data-raw") || codeEl.textContent || "";
      var prev = btn.textContent;
      copyText(raw).then(function () {
        var langEl = block.querySelector(".code-lang");
        var titleEl = block.querySelector(".code-title");
        trackEv("code_copy", {
          lang: langEl ? langEl.textContent.trim().toLowerCase() : "",
          title: titleEl ? titleEl.textContent.trim().slice(0, 80) : ""
        });
        btn.textContent = "copied";
        btn.classList.add("copied");
        setTimeout(function () {
          btn.textContent = prev;
          btn.classList.remove("copied");
        }, 1800);
      }).catch(function () {});
    });
  });

  /* 2. Reading progress bar */
  var bar = document.getElementById("read-progress");
  var article = document.querySelector("article.prose");
  if (bar && article) {
    var updateProgress = function () {
      var rect = article.getBoundingClientRect();
      var total = Math.max(1, article.offsetHeight - window.innerHeight * 0.65);
      var passed = Math.min(total, Math.max(0, -rect.top + window.innerHeight * 0.15));
      bar.style.width = ((passed / total) * 100).toFixed(2) + "%";
    };
    window.addEventListener("scroll", updateProgress, { passive: true });
    window.addEventListener("resize", updateProgress);
    updateProgress();
  }

  /* 3. TOC scrollspy */
  var tocLinks = Array.prototype.slice.call(document.querySelectorAll("aside.toc-rail .toc-list a"));
  if (tocLinks.length > 0 && "IntersectionObserver" in window) {
    var headings = tocLinks
      .map(function (a) { return document.getElementById(a.getAttribute("href").slice(1)); })
      .filter(Boolean);

    var setActive = function (id) {
      tocLinks.forEach(function (a) {
        a.classList.toggle("active", a.getAttribute("href") === "#" + id);
      });
    };

    var observer = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (entry.isIntersecting) setActive(entry.target.id);
      });
    }, { rootMargin: "-80px 0px -70% 0px", threshold: 0 });

    headings.forEach(function (h) { observer.observe(h); });
    if (headings[0]) setActive(headings[0].id);
  }

  /* 4. Client-side tag filter on homepage */
  var filterBtns = Array.prototype.slice.call(document.querySelectorAll("[data-filter-tag]"));
  var postItems = Array.prototype.slice.call(document.querySelectorAll(".post-index li[data-tags]"));
  if (filterBtns.length > 0 && postItems.length > 0) {
    filterBtns.forEach(function (btn) {
      btn.addEventListener("click", function () {
        var tag = btn.getAttribute("data-filter-tag");
        trackEv("tag_filter", { tag: tag });
        filterBtns.forEach(function (b) { b.classList.toggle("active", b === btn); });
        postItems.forEach(function (item) {
          if (tag === "all") {
            item.classList.remove("hidden");
            return;
          }
          var tags = (item.getAttribute("data-tags") || "").split(",");
          item.classList.toggle("hidden", tags.indexOf(tag) === -1);
        });
      });
    });
  }
})();
