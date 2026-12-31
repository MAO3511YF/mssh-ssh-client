import { createRoot } from "react-dom/client";
import App from "./App";
import { applyTheme, loadTheme } from "./theme";
import { applyUiStyle, loadUiStyle } from "./ui-style";
import "./styles.css";
import "./ui-styles.css";

applyTheme(loadTheme());
applyUiStyle(loadUiStyle());

const root = document.getElementById("root");
if (root) createRoot(root).render(<App />);
