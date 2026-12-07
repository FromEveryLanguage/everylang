import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ListenViewer } from "./ListenViewer";

interface MockProps {
  children: React.ReactNode;
  className?: string;
}

// Who useRemoteParticipants reports; tests set this before rendering.
const roomState = vi.hoisted(() => ({
  participants: [] as Array<{ identity: string; trackPublications: Map<string, never> }>,
}));

// What the session says the speaker is speaking. `en` is the historical default;
// a test that wants a non-English talk sets this before rendering.
const sessionState = vi.hoisted(() => ({ sourceLanguage: "en" }));

vi.mock("./useSourceLanguage", () => ({
  useSourceLanguage: () => sessionState.sourceLanguage,
}));

vi.mock("./useLocale", () => ({
  LANGUAGE_BCP47: { French: "fr", English: "en" },
  useStrings: () => ({
    listenLive: "Listen Live",
    stopAudio: "Stop audio",
    liveListening: "Live listening",
    waitingForSpeaker: "Waiting for speaker",
    restartingTranslation: "Restarting translation",
    retry: "Retry",
    connecting: "Connecting",
    liveAudioError: "Live audio error",
    waitingForSpeech: "Waiting for speech",
  }),
}));

vi.mock("./LiveTranscript", () => ({
  LiveTranscript: ({ langCode }: { langCode: string }) => (
    <div data-testid="live-transcript">{langCode}</div>
  ),
}));

vi.mock("./getDocId", () => ({
  getDocId: () => "doc-test",
}));

vi.mock("@livekit/components-react", () => {
  return {
    LiveKitRoom: ({ children, className }: MockProps) => (
      <div data-testid="livekit-room" className={className}>
        {children}
      </div>
    ),
    RoomAudioRenderer: () => null,
    useRoomContext: () => null,
    useRemoteParticipants: () => roomState.participants,
  };
});

const participant = (identity: string) => ({
  identity,
  trackPublications: new Map<string, never>(),
});

describe("ListenViewer", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  // What the listener asked to hear: the `listen` demand its token request carries,
  // which is the only way a client asks for a translator bot.
  const tokenBody = () => {
    const call = fetchMock.mock.calls.find(([input]) => input === "/api/livekit/token");
    return JSON.parse((call?.[1] as RequestInit).body as string) as Record<string, unknown>;
  };
  // Anything but the token request: there is no other route to ask for a bot through.
  const otherRequests = () =>
    fetchMock.mock.calls.filter(([input]) => input !== "/api/livekit/token").length;

  beforeEach(() => {
    roomState.participants = [];
    sessionState.sourceLanguage = "en";
    Object.defineProperty(window.navigator, "sendBeacon", {
      configurable: true,
      value: vi.fn(() => true),
    });

    fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/livekit/token")) {
        return Promise.resolve({
          json: () => ({ token: "token-123", serverUrl: "wss://example.com" }),
        } as unknown as Response);
      }
      return Promise.resolve({ json: () => ({}) } as unknown as Response);
    });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps the LiveKit room from forcing the whole pane to full height", async () => {
    const user = userEvent.setup();
    render(<ListenViewer language="fr" />);

    await user.click(screen.getByRole("button", { name: /listen live/i }));

    await waitFor(() => expect(screen.getByTestId("livekit-room")).toBeInTheDocument());

    expect(screen.getByTestId("livekit-room")).toHaveClass("w-full");
    expect(screen.getByTestId("livekit-room")).toHaveClass("shrink-0");
    expect(screen.getByTestId("livekit-room")).toHaveClass("h-auto");
  });

  it("asks for its bot through the token, and only the token", async () => {
    // The supervisor starts our bot from the `listen` attribute once we've joined; the
    // client has nothing else to send, and nothing to repeat while the bot is missing.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    roomState.participants = [participant("organizer-host")];
    render(<ListenViewer language="French" />);

    fireEvent.click(screen.getByRole("button", { name: /listen live/i }));
    await waitFor(() => expect(screen.getByTestId("livekit-room")).toBeInTheDocument());
    expect(tokenBody()).toMatchObject({ role: "attendee", listenLanguage: "fr" });

    // Speaker live, bot not yet here: the degraded state is visible...
    expect(screen.getByText(/restarting translation/i)).toBeInTheDocument();
    // ...and waiting it out sends nothing more.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(35_000);
    });
    expect(otherRequests()).toBe(0);
  });

  it("goes green once the supervisor's bot for its language is in the room", async () => {
    roomState.participants = [participant("organizer-host"), participant("translator-fr")];
    render(<ListenViewer language="fr" />);

    fireEvent.click(screen.getByRole("button", { name: /listen live/i }));
    await waitFor(() => expect(screen.getByTestId("livekit-room")).toBeInTheDocument());
    expect(screen.queryByText(/restarting translation/i)).not.toBeInTheDocument();
  });

  it("asks for no bot when the chosen language is the one being spoken", async () => {
    // "Original" is whatever the speaker is speaking, so it moves with the session:
    // in a Spanish-spoken service, choosing Spanish means hearing the speaker, not
    // paying a bot to translate Spanish into Spanish.
    sessionState.sourceLanguage = "es";
    roomState.participants = [participant("organizer-host")];
    render(<ListenViewer language="es" />);

    fireEvent.click(screen.getByRole("button", { name: /listen live/i }));
    await waitFor(() => expect(screen.getByTestId("livekit-room")).toBeInTheDocument());

    // The token carries no `listen` demand for a language nobody translates.
    expect(tokenBody()).not.toHaveProperty("listenLanguage");
  });

  it("still asks for a bot when English is a target rather than the source", async () => {
    // The mirror of the case above, and the one the old hard-coded `en` got wrong:
    // with a Spanish speaker, English is an ordinary translation target.
    sessionState.sourceLanguage = "es";
    roomState.participants = [participant("organizer-host")];
    render(<ListenViewer language="en" />);

    fireEvent.click(screen.getByRole("button", { name: /listen live/i }));
    await waitFor(() => expect(screen.getByTestId("livekit-room")).toBeInTheDocument());

    expect(tokenBody()).toMatchObject({ listenLanguage: "en" });
  });
});
