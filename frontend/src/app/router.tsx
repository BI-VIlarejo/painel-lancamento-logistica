/**
 * Roteador SPA leve sobre a History API do navegador (sem dependências externas).
 *
 * Centraliza `navigate` e o hook `usePathname` disparando `popstate` para manter
 * todos os componentes sincronizados com a URL ativa.
 */

import { useEffect, useState } from "react";

/** Atualiza o caminho na barra de endereços e notifica os assinantes de `usePathname`. */
export function navigate(path: string): void {
  if (window.location.pathname !== path) window.history.pushState({}, "", path);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

/** Hook reativo que retorna o `window.location.pathname` atual. */
export function usePathname(): string {
  const [path, setPath] = useState(() => window.location.pathname);
  useEffect(() => {
    const update = () => setPath(window.location.pathname);
    window.addEventListener("popstate", update);
    return () => window.removeEventListener("popstate", update);
  }, []);
  return path;
}
