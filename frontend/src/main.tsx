/**
 * Ponto de entrada React do Portal de Logística e do PWA do Terminal do Ônibus.
 *
 * Carrega estilos globais e monta `<App />` no elemento `#root` em `StrictMode`.
 */

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app/App";
import "./styles/global.css";

const root = document.getElementById("root");
if (!root) throw new Error("Elemento #root não encontrado.");

createRoot(root).render(<StrictMode><App /></StrictMode>);
