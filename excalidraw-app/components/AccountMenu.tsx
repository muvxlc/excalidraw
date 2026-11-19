import { loginIcon } from "@excalidraw/excalidraw/components/icons";
import { useI18n } from "@excalidraw/excalidraw/i18n";
import { MainMenu } from "@excalidraw/excalidraw/index";

import { useAtomValue } from "../app-jotai";
import {
  authErrorAtom,
  authReadyAtom,
  authUserAtom,
  signInToAccount,
  signOutOfAccount,
} from "../auth";

import styles from "./AccountMenu.module.scss";

export const AccountMenu = () => {
  const user = useAtomValue(authUserAtom);
  const ready = useAtomValue(authReadyAtom);
  const error = useAtomValue(authErrorAtom);
  const { t } = useI18n();
  const account = user && (user.displayName || user.email || user.uid);

  return (
    <>
      <MainMenu.Item
        className={styles.action}
        icon={loginIcon}
        disabled={!ready}
        title={account || undefined}
        onSelect={user ? signOutOfAccount : signInToAccount}
      >
        {user ? `Sign out (${account})` : t("labels.signIn")}
      </MainMenu.Item>
      {error && (
        <MainMenu.ItemCustom>
          <span role="status">{error}</span>
        </MainMenu.ItemCustom>
      )}
      <MainMenu.Separator />
    </>
  );
};
