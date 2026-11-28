(function () {
  "use strict";

  function getCsrfToken() {
    var meta = document.querySelector('meta[name="csrf-token"]');
    return meta ? meta.getAttribute("content") || "" : "";
  }

  function injectFormToken(form) {
    if (!form || !form.tagName || form.tagName.toUpperCase() !== "FORM") return;
    var method = (form.getAttribute("method") || "GET").toUpperCase();
    if (method === "GET") return;
    var token = getCsrfToken();
    if (!token) return;

    var existing = form.querySelector('input[name="_csrf"]');
    if (existing) {
      existing.value = token;
      return;
    }

    var input = document.createElement("input");
    input.type = "hidden";
    input.name = "_csrf";
    input.value = token;
    form.appendChild(input);
  }

  function injectAllForms(root) {
    var scope = root || document;
    var forms = scope.querySelectorAll ? scope.querySelectorAll("form") : [];
    for (var i = 0; i < forms.length; i++) {
      injectFormToken(forms[i]);
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () {
      injectAllForms(document);
    });
  } else {
    injectAllForms(document);
  }

  document.addEventListener(
    "submit",
    function (e) {
      if (e.target && e.target.tagName === "FORM") {
        injectFormToken(e.target);
      }
    },
    true
  );

  // Wrap fetch to automatically attach X-CSRF-Token on same-origin state-changing calls
  if (typeof window.fetch === "function") {
    var originalFetch = window.fetch.bind(window);
    window.fetch = function (input, init) {
      var opts = init ? Object.assign({}, init) : {};
      var method = (opts.method || (input && typeof input === "object" && input.method) || "GET").toUpperCase();
      var urlStr = typeof input === "string" ? input : (input && input.url) || "";
      var isSameOrigin = !/^https?:\/\//i.test(urlStr) || urlStr.indexOf(window.location.origin) === 0;

      if (isSameOrigin && method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
        var token = getCsrfToken();
        if (token) {
          var headers = new Headers(opts.headers || (input && typeof input === "object" && input.headers) || {});
          if (!headers.has("X-CSRF-Token") && !headers.has("x-csrf-token")) {
            headers.set("X-CSRF-Token", token);
          }
          opts.headers = headers;
        }
      }
      return originalFetch(input, opts);
    };
  }

  // Safe HTML escaping helper for dynamic DOM rendering
  window.escapeHtml = function (value) {
    if (value === null || value === undefined) return "";
    return String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  };

  // Safe DOM builder for admin/staff search autocomplete results (prevents XSS)
  window.renderAutocompleteItems = function (container, items) {
    if (!container) return;
    container.innerHTML = "";
    (items || []).forEach(function (item) {
      var row = document.createElement("div");
      row.className = "autocomplete-item";
      row.addEventListener("click", function () {
        var url = String(item.url || "");
        if (url.startsWith("/") && !url.startsWith("//")) {
          window.location.href = url;
        }
      });
      if (item.image) {
        var img = document.createElement("img");
        var imgUrl = String(item.image || "");
        img.src = imgUrl.startsWith("/") || /^https?:\/\//i.test(imgUrl) ? imgUrl : "/images/placeholder.png";
        img.onerror = function () {
          this.src = "/images/placeholder.png";
        };
        row.appendChild(img);
      }
      var textWrap = document.createElement("div");
      var labelSpan = document.createElement("span");
      labelSpan.textContent = item.label || "";
      textWrap.appendChild(labelSpan);
      if (item.sub) {
        var subSmall = document.createElement("small");
        subSmall.textContent = item.sub;
        textWrap.appendChild(subSmall);
      }
      row.appendChild(textWrap);
      container.appendChild(row);
    });
  };
})();
