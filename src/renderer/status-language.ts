import { createContext, useContext } from "react";
import type { AppLanguage } from "../shared/types";

const StatusLanguageContext = createContext<AppLanguage>("de");

export const StatusLanguageProvider = StatusLanguageContext.Provider;

export function useStatusLanguage(): AppLanguage {
  return useContext(StatusLanguageContext);
}
