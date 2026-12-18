import type {
    InboxSegmentKey,
    PaymentsTabKey,
    RecordLink,
    SalesView,
    SubjectKind,
} from "@clientbridge/app-core";
import type { NavigatorScreenParams } from "@react-navigation/native";

export type TabParamList = {
    Today: undefined;
    Schedule: undefined;
    Clients: undefined;
    Inbox:
        | {
              segment?: InboxSegmentKey;
              create?: number | undefined;
              open?: string | undefined;
              threadId?: string | undefined;
              request?: number | undefined;
          }
        | undefined;
};

export type RootStackParamList = {
    Tabs: NavigatorScreenParams<TabParamList> | undefined;
    Payments:
        | {
              tab?: PaymentsTabKey | undefined;
              view?: SalesView | undefined;
              dispute?: string | undefined;
          }
        | undefined;
    Search: undefined;
    Assistant: { question?: string; record?: RecordLink } | undefined;
    Notifications: undefined;
    Setup: undefined;
    Business: undefined;
    Services: undefined;
    Team: { hours?: boolean } | undefined;
    GettingPaid: undefined;
    GetSetUp: { brand?: boolean } | undefined;
    Taxes: undefined;
    ClientHistory: { clientId: string; name: string };
    ClientSubjects: { clientId: string; name: string; kind: SubjectKind };
    ClientWallet: { clientId: string; name: string };
    Classes: undefined;
    Recurrences: undefined;
    Reminders: undefined;
    Resources: undefined;
    Security: undefined;
    OnlineBooking: undefined;
};
