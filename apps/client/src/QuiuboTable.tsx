import { useEffect, useState, type ReactNode } from "react";
import i18n from "@/i18n";
import { enterFromQuiubo } from "@/lib/api";
import { pass, quiet, tellQuiubo } from "@/quiubo";
import { getSocket } from "@/socket";
import { useSoundStore } from "@/hooks/useSound";
import { useAuthStore } from "@/stores/auth-store";

let arriving: Promise<string> | undefined;

async function arrive(): Promise<string> {
  const { user, token, room } = await enterFromQuiubo(pass);
  await i18n.changeLanguage(user.locale);
  useSoundStore.setState({ muted: quiet });
  localStorage.setItem("bingo-token", token);
  useAuthStore.setState({ user, token, isAuthenticated: true });
  // The server says when a finished game is stored. Quiubo then gives its tapitas.
  getSocket().on("game:saved", () => tellQuiubo("saved"));
  return room;
}

/** Signs the friend in, then shows the game. Quiubo covers this page until it is ready. */
export function QuiuboTable({ open, children }: { open: (room: string) => void; children: ReactNode }) {
  const [here, setHere] = useState(false);
  useEffect(() => {
    let current = true;
    (arriving ??= arrive()).then(
      (room) => {
        if (!current) return;
        open(room);
        setHere(true);
        tellQuiubo("ready");
      },
      () => tellQuiubo("failed"),
    );
    return () => { current = false; };
  }, [open]);
  return here ? children : null;
}

/** Every way out of a table ends at the home page. From Quiubo, home is Quiubo. */
export function BackToQuiubo() {
  useEffect(() => tellQuiubo("leave"), []);
  return null;
}
