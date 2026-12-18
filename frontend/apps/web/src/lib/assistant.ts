import type { RecordLink } from "@clientbridge/app-core";
import { createContext, useContext } from "react";

export interface ChatOpening {
    record?: RecordLink | null;
    question?: string;
}

export interface AssistantShell {
    // offered to the business and turned on by the owner, so its surfaces show
    available: boolean;
    offered: boolean;
    enabled: boolean;
    businessId: string | null;
    ask: (opening?: ChatOpening) => void;
    review: (proposalId: string) => void;
}

export const AssistantContext = createContext<AssistantShell>({
    available: false,
    offered: false,
    enabled: false,
    businessId: null,
    ask: () => undefined,
    review: () => undefined,
});

export function useAssistantShell(): AssistantShell {
    return useContext(AssistantContext);
}
