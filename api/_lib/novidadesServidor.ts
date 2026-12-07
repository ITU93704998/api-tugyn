import type { Firestore } from "firebase-admin/firestore";
import { lerConfig } from "./sistema";

/**
 * Interruptores do painel (Apoiador › Novidades) conferidos NO SERVIDOR. Toda função nova entra atrás de uma novidade,
 * desligada por padrão; o que roda no servidor por conta dela confere aqui o mesmo id, para que desligar no painel
 * desligue de verdade (não só esconda o botão no app). "apoiadores" e "todos" contam como ligado (quem pode usar é
 * decidido no app ou por outra conferência, como a assinatura). Com vários ids, todos precisam estar ligados.
 * Na dúvida (novidade ausente, config ilegível), desligado. `lerConfig` guarda a config por 30 s.
 */
export async function novidadeLigadaNoServidor(db: Firestore, ...ids: string[]): Promise<boolean> {
  try {
    const novidades = (await lerConfig(db))?.apoiador?.novidades ?? [];
    return ids.every((id) => {
      const estado = novidades.find((n) => n.id === id)?.estado;
      return estado === "apoiadores" || estado === "todos";
    });
  } catch {
    return false;
  }
}
