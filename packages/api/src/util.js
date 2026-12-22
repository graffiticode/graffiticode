// A language's id: up to five digits, with or without its L ("0002", "L0002",
// or the number itself). A task's `lang` is the caller's text and it names the
// host its program and the caller's token are sent to, so nothing else is one.
const LANG_ID_RE = /^[Ll]?\d{1,5}$/;
export function isLangId(lang) {
  if (typeof lang === "number") return Number.isInteger(lang) && lang >= 0 && lang <= 99999;
  return typeof lang === "string" && LANG_ID_RE.test(lang);
}

export function getCompilerHost(lang, config) {
  config = config || global.config || {};
  if (config.useLocalCompiles) {
    return "localhost";
  }
  lang = lang.toLowerCase();
  lang = lang.indexOf("l") === 0 && lang || "l" + lang;
  if (config.hosts && config.hosts[lang]) {
    return config.hosts[lang];
  }
  return `${lang}.graffiticode.org`;
}

export function getCompilerPort(lang, config) {
  config = config || global.config || {};
  lang = lang.toLowerCase();
  if (config.useLocalCompiles) {
    lang = lang.indexOf("l") === 0 && lang.substring(1) || lang;
    return `5${lang}`;
  }
  lang = lang.indexOf("l") === 0 && lang || "l" + lang;
  if (config.ports && config.ports[lang]) {
    return config.ports[lang];
  }
  return "443";
}

export function isNonEmptyString(str) {
  return (typeof (str) === "string" && str.length > 0);
}

export function isNonNullObject(obj) {
  return (typeof obj === "object" && obj !== null);
}
