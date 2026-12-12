"use client";

import { useEffect } from "react";

/**
 * ثبت Service Worker برای هر سه برند (قاضی هوشمند و روکسیرا).
 * کامپوننت سبک و بدون UI است؛ در صورت عدم پشتیبانی یا خطا بی‌صدا رد می‌شود.
 */
export function PwaRegister() {
  useEffect(() => {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;

    const register = () => {
      navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => undefined);
    };

    if (document.readyState === "complete") {
      register();
    } else {
      window.addEventListener("load", register, { once: true });
      return () => window.removeEventListener("load", register);
    }
  }, []);

  return null;
}

export default PwaRegister;
