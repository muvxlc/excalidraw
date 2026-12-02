import {
  loginIcon,
  ExcalLogo,
  eyeIcon,
  brainIcon,
} from "@excalidraw/excalidraw/components/icons";
import { useI18n } from "@excalidraw/excalidraw/i18n";
import { MainMenu } from "@excalidraw/excalidraw/index";
import React from "react";

import { isDevEnv } from "@excalidraw/common";

import type { Theme } from "@excalidraw/element/types";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";

import { LanguageList } from "../app-language/LanguageList";
import { isExcalidrawPlusSignedUser } from "../app_constants";
import { useAtomValue, useSetAtom } from "../app-jotai";
import { authUserAtom, oidcEnabled } from "../auth";

import { AccountMenu } from "./AccountMenu";
import { aiSettingsDialogOpenAtom } from "./AISettingsDialog";
import { ownerDocumentsOpenAtom } from "./OwnerDocuments";

import { saveDebugState } from "./DebugCanvas";

export const openAIDiagram = (api: ExcalidrawImperativeAPI | null) =>
  api?.updateScene({
    appState: { openDialog: { name: "ttd", tab: "text-to-diagram" } },
  });

export const AppMainMenu: React.FC<{
  onCollabDialogOpen: () => any;
  isCollaborating: boolean;
  isCollabEnabled: boolean;
  theme: Theme | "system";
  refresh: () => void;
  onAIDiagramOpen: () => void;
}> = React.memo((props) => {
  const { t } = useI18n();
  const setAISettingsDialogOpen = useSetAtom(aiSettingsDialogOpenAtom);
  const openOwnerDocuments = useSetAtom(ownerDocumentsOpenAtom);
  const authUser = useAtomValue(authUserAtom);
  return (
    <MainMenu>
      {oidcEnabled && <AccountMenu />}
      {authUser && !props.isCollaborating && (
        <MainMenu.Item onSelect={() => openOwnerDocuments(true)}>
          My documents
        </MainMenu.Item>
      )}
      <MainMenu.DefaultItems.LoadScene />
      <MainMenu.DefaultItems.SaveToActiveFile />
      <MainMenu.DefaultItems.Export />
      <MainMenu.DefaultItems.SaveAsImage />
      <MainMenu.DefaultItems.PageSetup />
      {props.isCollabEnabled && (
        <MainMenu.DefaultItems.LiveCollaborationTrigger
          isCollaborating={props.isCollaborating}
          onSelect={() => props.onCollabDialogOpen()}
        />
      )}
      <MainMenu.DefaultItems.CommandPalette className="highlighted" />
      <MainMenu.DefaultItems.SearchMenu />
      <MainMenu.Item icon={brainIcon} onSelect={props.onAIDiagramOpen}>
        AI Diagram
      </MainMenu.Item>
      <MainMenu.Item
        icon={brainIcon}
        onSelect={() => setAISettingsDialogOpen(true)}
      >
        AI Settings
      </MainMenu.Item>
      <MainMenu.DefaultItems.Help />
      <MainMenu.DefaultItems.ClearCanvas />
      <MainMenu.Separator />
      <MainMenu.ItemLink
        icon={ExcalLogo}
        href={`${
          import.meta.env.VITE_APP_PLUS_LP
        }/plus?utm_source=excalidraw&utm_medium=app&utm_content=hamburger`}
        className=""
      >
        Excalidraw+
      </MainMenu.ItemLink>
      <MainMenu.DefaultItems.Socials />
      {!oidcEnabled && (
        <MainMenu.ItemLink
          icon={loginIcon}
          href={`${import.meta.env.VITE_APP_PLUS_APP}${
            isExcalidrawPlusSignedUser ? "" : "/sign-up"
          }?utm_source=signin&utm_medium=app&utm_content=hamburger`}
          className="highlighted"
        >
          {isExcalidrawPlusSignedUser ? t("labels.signIn") : t("labels.signUp")}
        </MainMenu.ItemLink>
      )}
      {isDevEnv() && (
        <MainMenu.Item
          icon={eyeIcon}
          onSelect={() => {
            if (window.visualDebug) {
              delete window.visualDebug;
              saveDebugState({ enabled: false });
            } else {
              window.visualDebug = { data: [] };
              saveDebugState({ enabled: true });
            }
            props?.refresh();
          }}
        >
          Visual Debug
        </MainMenu.Item>
      )}
      <MainMenu.Separator />
      <MainMenu.DefaultItems.Preferences />
      <MainMenu.DefaultItems.ToggleTheme allowSystemTheme theme={props.theme} />
      <MainMenu.ItemCustom>
        <LanguageList style={{ width: "100%" }} />
      </MainMenu.ItemCustom>
      <MainMenu.DefaultItems.ChangeCanvasBackground />
    </MainMenu>
  );
});
