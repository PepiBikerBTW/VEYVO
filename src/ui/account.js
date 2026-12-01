/*
 * ui/account.js - the optional account (VeyvoUI.account, dialog 'account'): a sync engine around
 * VeyvoAccount (core/account.js) and its screens. Contract: docs/accounts.md.
 *
 * What is stored where:
 *   VeyvoPlatform.secrets 'veyvo-account'   the session (email, token, data key) as one string
 *   localStorage 'veyvo-account-meta'       bookkeeping without secrets (readMeta): revision, seen (the highest revision
 *                                           this device has ever seen), id (of the content it knows), pending upload, hold, ...
 *   localStorage 'veyvo-account-base'       ids and short hashes of the content device and server have in common
 *                                           (VeyvoStore.mergeDigest), for the three-way merge
 * Nothing of the account goes into the state, backups, undo or the console. Passwords and the recovery code live only in
 * the fields of the open dialog.
 *
 * The rules of the engine (createEngine, tested without a DOM):
 *   - it uploads VeyvoStore.exportBackup, the same content as Settings › Exportovat zálohu, and only when it changed;
 *   - it never uploads while `hold` is set: 'new' (a backup is on the server and the runner has not decided about it on
 *     this device) or 'empty' (this device lost its data, e.g. "Smazat všechna data", and the server still has a backup);
 *   - an empty state never becomes a backup;
 *   - it looks for changes of the other devices after a start, on return to the app and every lookMs while it is open
 *     (mayLook: visible, online, no dialog over the page), and takes them over without a word when there is nothing new;
 *   - when another device wrote in between, its backup is merged here first (three-way when this device's known content is
 *     an ancestor of it, safety copy, Undo), then uploaded; an unreadable or newer backup stops it: nothing on the server
 *     is overwritten;
 *   - an Undo of a restore or of a merge asks for a decision again before anything is uploaded.
 */
(function (root) {
  'use strict';

  const UI = root.VeyvoUI;
  const app = UI.app;
  const I18n = root.VeyvoI18n;
  const Store = root.VeyvoStore;
  const A = root.VeyvoAccount;
  const Format = root.VeyvoFormat;
  const dom = UI.dom, h = dom.h, fmt = UI.fmt, icons = UI.icons;
  const P = () => root.VeyvoPlatform;
  const S = () => UI.settings;

  const MESSAGES = {
    cs: {
      title: 'Účet a záloha',
      more: 'Účet a záloha',
      moreOff: 'Stejná data v telefonu i v počítači',
      unsupported: 'Tahle verze VEYVO neumí zálohu zašifrovat, takže účet tu nejde použít. Zálohu si můžeš uložit do souboru.',
      intro: {
        title: 'Účet VEYVO',
        lead: 'Stejná data v telefonu i v počítači. A když aplikaci smažeš nebo změníš telefon, přihlásíš se a máš je zpátky.',
        local: 'Data jsou dál v tomto zařízení. VEYVO funguje i bez internetu a bez účtu.',
        encrypted: 'Zálohu zašifruje už tvoje zařízení. Server ji uloží, ale přečíst ji neumí nikdo kromě tebe.',
        night: 'Server běží u autora doma a v noci (zhruba 22:30 až 6:20) většinou spí. Změny pak počkají a odešlou se samy.',
        sync: 'Na telefonu i v počítači se přihlásíš stejně a VEYVO mezi nimi data srovnává samo, většinou do minuty.'
      },
      create: {
        open: 'Vytvořit účet',
        title: 'Vytvořit účet',
        lead: 'Stačí e-mail a heslo. Po vytvoření dostaneš obnovovací kód.',
        submit: 'Vytvořit účet',
        toSignIn: 'Už účet mám'
      },
      signIn: {
        open: 'Přihlásit se',
        again: 'Přihlásit se znovu',
        title: 'Přihlásit se',
        lead: 'Přihlas se svým účtem VEYVO.',
        submit: 'Přihlásit se',
        forgot: 'Nepamatuju si heslo',
        toCreate: 'Vytvořit účet'
      },
      recover: {
        title: 'Zapomenuté heslo',
        lead: 'Zadej obnovovací kód a nové heslo. Starý kód pak přestane platit a dostaneš nový. Ostatní zařízení se odhlásí.',
        submit: 'Nastavit nové heslo',
        lost: 'Bez hesla i kódu se záloha obnovit nedá. Neumí to nikdo, ani autor VEYVO.'
      },
      field: {
        email: 'E-mail',
        emailHint: 'Jen přihlašovací jméno. Nic na něj neposíláme a neověřujeme ho.',
        password: 'Heslo',
        newPassword: 'Nové heslo',
        currentPassword: 'Současné heslo',
        passwordHint: 'Aspoň {n} znaků. Nejlépe několik slov, která jinde nepoužíváš.',
        show: 'Zobrazit',
        hide: 'Skrýt',
        showAria: 'Zobrazit heslo',
        hideAria: 'Skrýt heslo',
        code: 'Obnovovací kód',
        codeHint: '32 znaků. Pomlčky, mezery a velikost písmen nevadí.'
      },
      strength: {
        ok: 'Tohle heslo jde použít.',
        strong: 'Dlouhé heslo, to je dobře.',
        short: 'Je krátké, chce to aspoň {n} znaků.',
        long: 'Je moc dlouhé.',
        email: 'Nesmí být stejné jako e-mail.',
        simple: 'Je moc jednoduché, uhodne se snadno.'
      },
      consent: {
        adult: 'Je mi aspoň 18 let a znám zásady ochrany osobních údajů.',
        policy: 'Otevřít zásady ochrany osobních údajů',
        health: 'Souhlasím, aby VEYVO na svém serveru ukládalo moje zašifrovaná data včetně údajů o zdraví (tep, regenerace, bolest, nemoc, zdravotní odpovědi) a přenášelo je do mých přihlášených zařízení. Souhlas odvolám smazáním účtu.',
        missing: 'Bez obou souhlasů účet vytvořit nejde.'
      },
      code: {
        title: 'Ulož si obnovovací kód',
        eyebrow: 'Zobrazí se jen teď',
        lead: 'Když zapomeneš heslo, dostaneš se k záloze jen s tímhle kódem.',
        warning: 'Kdo ztratí heslo i kód, přijde o zálohu. Neumí ji otevřít nikdo, ani autor VEYVO.',
        copy: 'Kopírovat kód',
        copied: 'Kód je zkopírovaný.',
        copyFailed: 'Kopírování se nepovedlo. Opiš si kód ručně.',
        save: 'Uložit do souboru',
        saved: 'Soubor s kódem je uložený.',
        confirm: 'Napiš poslední 4 znaky kódu',
        confirmHint: 'Tím potvrdíš, že ho máš uložený mimo tuhle aplikaci.',
        wrong: 'To nejsou poslední 4 znaky kódu.',
        done: 'Mám ho uložený',
        leaveTitle: 'Odejít bez uloženého kódu?',
        leaveBody: 'Kód už znovu neuvidíš. Nový si můžeš vytvořit v účtu, dokud znáš heslo.',
        leave: 'Odejít',
        fileName: 'veyvo-obnovovaci-kod.txt',
        fileTitle: 'Obnovovací kód VEYVO',
        fileAccount: 'Účet: {email}',
        fileText: 'S tímhle kódem nastavíš nové heslo, když to staré zapomeneš. Kdo ztratí heslo i kód, přijde o zálohu. Nikomu ho nedávej.',
        notStored: 'Přihlášení se nepodařilo v tomto zařízení uložit, po restartu se přihlas znovu.'
      },
      restore: {
        title: 'Našli jsme tvoji zálohu',
        loading: 'Stahuji zálohu a otevírám ji v tomto zařízení.',
        leadEmpty: 'V tomto zařízení zatím nejsou žádná data. Můžeš je rovnou obnovit.',
        leadData: 'V tomto zařízení už nějaká data jsou. Rozhodni, co s nimi. Dokud se nerozhodneš, nic se nezálohuje a záloha na serveru zůstane, jak je.',
        leadWiped: 'V tomto zařízení data chybí nebo byla smazaná. Na serveru je dál tvoje záloha. Dokud se nerozhodneš, nic ji nepřepíše.',
        go: 'Obnovit data',
        choose: 'Sloučit, nebo nahradit',
        chooseText: 'Ukáže, co v záloze je, a nabídne sloučení nebo nahrazení.',
        keep: 'Nechat data v tomto zařízení',
        keepText: 'Zálohovat odsud. Dosavadní záloha zůstane mezi staršími verzemi, dokud ji nevytlačí novější.',
        keepTitle: 'Zálohovat data z tohoto zařízení?',
        keepBody: 'Data ze zálohy se sem nenačtou. Dosavadní záloha zůstane mezi verzemi v účtu jen do té doby, než ji vytlačí novější. Ostatní zařízení s tímhle účtem převezmou data odsud: co tady chybí, zmizí i z nich.',
        keepConfirm: 'Zálohovat odsud',
        later: 'Rozhodnout později',
        done: 'Data jsou obnovená ze zálohy.',
        from: 'Záloha z {when}',
        fromDevice: 'Záloha z {when}, {device}',
        plan: 'tréninkový plán'
      },
      main: {
        title: 'Účet a záloha',
        open: 'Spravovat účet',
        now: 'Synchronizovat teď',
        last: 'Naposledy synchronizováno {when}',
        none: 'Zatím tu není žádná záloha.',
        decide: 'Rozhodnout, co se zálohou',
        overwrite: 'Zálohovat odsud jako novou verzi',
        versions: 'Verze zálohy',
        versionsSub: 'Server drží poslední 3 a po jedné z posledních 14 dnů, kdy se zálohovalo.',
        versionSub: '{device}, {kb} kB',
        restore: 'Obnovit',
        restoreAria: 'Obnovit zálohu z {when}',
        devices: 'Přihlášená zařízení',
        current: 'toto zařízení',
        used: 'naposledy {when}',
        others: 'Odhlásit ostatní zařízení',
        othersTitle: 'Odhlásit ostatní zařízení?',
        othersBody: 'Data v nich zůstanou, jen se z nich přestane zálohovat.',
        othersDone: 'Ostatní zařízení jsou odhlášená.',
        security: 'Přihlášení',
        password: 'Změnit heslo',
        newCode: 'Nový obnovovací kód',
        signOut: 'Odhlásit se',
        signOutTitle: 'Odhlásit se z účtu?',
        signOutBody: 'Data v tomto zařízení zůstanou a záloha na serveru taky. Jen se přestane zálohovat.',
        signOutPending: 'Poslední změny ještě nejsou zálohované. Zůstanou jen v tomto zařízení.',
        signedOut: 'Odhlášeno. Data v zařízení zůstala.',
        remove: 'Smazat účet',
        loadFailed: 'Verze a zařízení teď nejde načíst. {reason}',
        retry: 'Zkusit znovu'
      },
      password: {
        title: 'Změnit heslo',
        lead: 'Ostatní zařízení se odhlásí. Obnovovací kód zůstane stejný.',
        submit: 'Změnit heslo',
        done: 'Heslo je změněné.'
      },
      newCode: {
        title: 'Nový obnovovací kód',
        lead: 'Starý kód přestane platit. Pro potvrzení zadej heslo.',
        submit: 'Vytvořit nový kód'
      },
      remove: {
        title: 'Smazat účet',
        lead: 'Smaže účet i všechny zálohy na serveru. Nejde to vzít zpět. Data v tomto zařízení zůstanou.',
        copy: 'Z druhé kopie na tomtéž serveru zmizí přibližně do 8 dnů.',
        typeLabel: 'Pro potvrzení napiš {word}',
        submit: 'Smazat účet a zálohy',
        done: 'Účet i zálohy na serveru jsou smazané. Data v zařízení zůstala.'
      },
      back: 'Zpět',
      state: {
        off: 'Bez účtu', saved: 'Synchronizováno', waiting: 'Čeká na odeslání', saving: 'Synchronizuji', offline: 'Server spí', error: 'Vyžaduje pozornost',
        hold: 'Čeká na tebe', empty: 'Není co zálohovat', signedOut: 'Odhlášeno'
      },
      text: {
        off: 'Účet není přihlášený, data jsou jen v tomto zařízení.',
        saved: 'Data jsou uložená na serveru, naposledy {when}.',
        savedNoTime: 'Všechno je uložené na serveru.',
        waiting: 'Změny se odešlou za chvíli.',
        saving: 'Synchronizuji teď.',
        offline: 'Server záloh teď spí nebo není dostupný. Tvoje data jsou v bezpečí v tomto zařízení a odešlou se později sama.',
        hold: 'Na serveru je tvoje záloha. Rozhodni, jestli ji sem obnovit. Do té doby se nic nezálohuje a nic nepřepíše.',
        empty: 'Až tu bude první běh, regenerace nebo plán, zazálohují se samy.',
        signedOut: 'Přihlas se znovu, ať se může dál zálohovat. Data v zařízení zůstala.'
      },
      toast: {
        merged: 'Převzaty změny z tvého jiného zařízení. {detail}',
        runsRemoved: { one: 'Odebrán {n} běh, který je jinde smazaný.', few: 'Odebrány {n} běhy, které jsou jinde smazané.', many: 'Odebráno {n} běhu, který je jinde smazaný.', other: 'Odebráno {n} běhů, které jsou jinde smazané.' },
        notRemoved: 'Odhlášeno, ale přihlášení se z úložiště zařízení nepodařilo smazat. VEYVO ho nepoužije a při dalším spuštění ho zkusí smazat znovu.',
        otherAccount: 'Tahle záloha patří k jinému přihlášení, proto se nic neobnovilo.',
        saved: 'Synchronizováno.',
        unchanged: 'Všechno už je synchronizované.',
        signedOut: 'Z účtu tě server odhlásil. Přihlas se znovu, ať se může dál zálohovat.',
        hold: 'Záloha čeká na tvoje rozhodnutí.',
        later: 'Účet se minule nepodařilo vytvořit, server spal. Zkusíš to teď?',
        open: 'Otevřít'
      },
      error: {
        offline: 'Server záloh teď spí nebo není dostupný (v noci zhruba od 22:30 do 6:20 bývá vypnutý). Tvoje data jsou v bezpečí v tomto zařízení. Zkus to později.',
        server: 'Server záloh teď odpověděl chybou. Tvoje data jsou v bezpečí v tomto zařízení, zkusí se to znovu.',
        too_many: 'Moc pokusů za sebou. Zkus to za chvíli.',
        signed_out: 'Přihlášení vypršelo. Přihlas se znovu.',
        wrong_login: 'E-mail nebo heslo nesedí.',
        wrong_password: 'Heslo nesedí.',
        wrong_recovery: 'E-mail nebo obnovovací kód nesedí.',
        code_invalid: 'Tohle není celý obnovovací kód. Má 32 znaků.',
        ticket_expired: 'Trvalo to moc dlouho. Zkus to znovu od začátku.',
        email_invalid: 'Tohle není e-mailová adresa.',
        email_taken: 'Účet s tímhle e-mailem už existuje. Přihlas se, nebo použij jiný e-mail.',
        password_weak: 'Tohle heslo použít nejde.',
        consent_missing: 'Server tuhle verzi souhlasu nepřijal. Aktualizuj VEYVO.',
        registration_closed: 'Nové účty teď nejde vytvářet. Zkus to později.',
        server_full: 'Na serveru teď není místo. Data jsou v bezpečí v tomto zařízení.',
        conflict: 'Zálohuje víc zařízení najednou. Zkusí se to znovu.',
        later: 'Změny z jiného zařízení se převezmou, až zavřeš, co máš otevřené.',
        busy: 'Server záloh má teď napilno. Zkusí se to za chvíli znovu.',
        no_backup: 'Tahle verze zálohy už na serveru není.',
        backup_missing: 'Soubor téhle zálohy server ztratil. Data v tomto zařízení jsou v pořádku. Zkus starší verzi, nebo odsud ulož novou.',
        rolled_back: 'Server nabízí starší zálohu, než jakou tohle zařízení už vidělo. Nic jsme neobnovili ani nepřepsali. Vyber verzi v seznamu, nebo odsud ulož novou.',
        too_large: 'Záloha je větší, než server přijme (3 MB). Ulož si zálohu do souboru.',
        damaged: 'Zálohu ze serveru nejde otevřít. Nic jsme nesmazali ani nepřepsali. Zkus starší verzi, nebo odsud ulož novou.',
        newer: 'Záloha je z novější verze VEYVO. Nejdřív aktualizuj aplikaci, do té doby se nic nepřepíše.',
        unsupported: 'Tohle zařízení neumí zálohu zašifrovat nebo otevřít.',
        safety_failed: 'Před sloučením se nepodařilo uložit bezpečnostní kopii, proto se nic nesloučilo.',
        merge_failed: 'Zálohu z jiného zařízení se nepodařilo sloučit. Na serveru zůstala beze změny.',
        host_not_allowed: 'Tahle verze VEYVO se k serveru záloh nesmí připojit.'
      }
    },
    en: {
      title: 'Account and backup',
      more: 'Account and backup',
      moreOff: 'The same data on phone and computer',
      unsupported: 'This version of VEYVO cannot encrypt a backup, so the account is not available here. You can save a backup to a file.',
      intro: {
        title: 'VEYVO account',
        lead: 'The same data on your phone and computer. And if you delete the app or change your phone, you sign in and it is back.',
        local: 'Your data is still on this device. VEYVO works offline and without an account too.',
        encrypted: 'Your device encrypts the backup first. The server stores it, but nobody except you can read it.',
        night: 'The server runs at the author’s home and usually sleeps at night (about 22:30 to 6:20, Prague time). Changes then wait and are sent on their own.',
        sync: 'Sign in the same way on your phone and computer, and VEYVO keeps the data on both the same, usually within a minute.'
      },
      create: {
        open: 'Create account',
        title: 'Create account',
        lead: 'An email and a password are enough. Then you get a recovery code.',
        submit: 'Create account',
        toSignIn: 'I already have an account'
      },
      signIn: {
        open: 'Sign in',
        again: 'Sign in again',
        title: 'Sign in',
        lead: 'Sign in with your VEYVO account.',
        submit: 'Sign in',
        forgot: 'I forgot my password',
        toCreate: 'Create account'
      },
      recover: {
        title: 'Forgotten password',
        lead: 'Enter your recovery code and a new password. The old code then stops working and you get a new one. Other devices are signed out.',
        submit: 'Set the new password',
        lost: 'Without both the password and the code the backup cannot be restored. Nobody can do it, not even the author of VEYVO.'
      },
      field: {
        email: 'Email',
        emailHint: 'Only your sign-in name. We send nothing to it and do not verify it.',
        password: 'Password',
        newPassword: 'New password',
        currentPassword: 'Current password',
        passwordHint: 'At least {n} characters. Best a few words you use nowhere else.',
        show: 'Show',
        hide: 'Hide',
        showAria: 'Show password',
        hideAria: 'Hide password',
        code: 'Recovery code',
        codeHint: '32 characters. Dashes, spaces and letter case do not matter.'
      },
      strength: {
        ok: 'You can use this password.',
        strong: 'A long password, good.',
        short: 'It is short, use at least {n} characters.',
        long: 'It is too long.',
        email: 'It must not be the same as your email.',
        simple: 'It is too simple and easy to guess.'
      },
      consent: {
        adult: 'I am at least 18 and I know the privacy policy.',
        policy: 'Open the privacy policy',
        health: 'I agree that VEYVO stores my encrypted data on its server, including health data (heart rate, recovery, pain, illness, health answers), and passes it to my signed-in devices. I withdraw this by deleting the account.',
        missing: 'The account needs both of your consents.'
      },
      code: {
        title: 'Save your recovery code',
        eyebrow: 'Shown only now',
        lead: 'If you forget your password, this code is the only way to your backup.',
        warning: 'Whoever loses both the password and the code loses the backup. Nobody can open it, not even the author of VEYVO.',
        copy: 'Copy the code',
        copied: 'The code is copied.',
        copyFailed: 'Copying failed. Write the code down.',
        save: 'Save to a file',
        saved: 'The file with the code is saved.',
        confirm: 'Type the last 4 characters of the code',
        confirmHint: 'This confirms that you have it stored outside this app.',
        wrong: 'These are not the last 4 characters of the code.',
        done: 'I have stored it',
        leaveTitle: 'Leave without storing the code?',
        leaveBody: 'You will not see the code again. You can make a new one in your account while you know the password.',
        leave: 'Leave',
        fileName: 'veyvo-recovery-code.txt',
        fileTitle: 'VEYVO recovery code',
        fileAccount: 'Account: {email}',
        fileText: 'With this code you set a new password if you forget the old one. Whoever loses both the password and the code loses the backup. Do not give it to anyone.',
        notStored: 'The sign-in could not be stored on this device. Sign in again after a restart.'
      },
      restore: {
        title: 'We found your backup',
        loading: 'Downloading the backup and opening it on this device.',
        leadEmpty: 'There is no data on this device yet. You can restore it right away.',
        leadData: 'There is already some data on this device. Decide what to do with it. Until you decide, nothing is backed up and the backup on the server stays as it is.',
        leadWiped: 'The data on this device is missing or was deleted. Your backup is still on the server. Nothing overwrites it until you decide.',
        go: 'Restore data',
        choose: 'Merge or replace',
        chooseText: 'Shows what the backup holds and offers to merge it or to replace your data.',
        keep: 'Keep the data on this device',
        keepText: 'Back up from here. The previous backup stays among the older versions until newer ones push it out.',
        keepTitle: 'Back up the data from this device?',
        keepBody: 'The data from the backup will not be loaded here. The previous backup stays among the versions in your account only until newer ones push it out. Other devices with this account take over the data from here: what is missing here disappears from them too.',
        keepConfirm: 'Back up from here',
        later: 'Decide later',
        done: 'Your data is restored from the backup.',
        from: 'Backup from {when}',
        fromDevice: 'Backup from {when}, {device}',
        plan: 'training plan'
      },
      main: {
        title: 'Account and backup',
        open: 'Manage account',
        now: 'Sync now',
        last: 'Last synced {when}',
        none: 'There is no backup yet.',
        decide: 'Decide about the backup',
        overwrite: 'Back up from here as a new version',
        versions: 'Backup versions',
        versionsSub: 'The server keeps the newest 3 and one of each of the last 14 days with a backup.',
        versionSub: '{device}, {kb} kB',
        restore: 'Restore',
        restoreAria: 'Restore the backup from {when}',
        devices: 'Signed-in devices',
        current: 'this device',
        used: 'last used {when}',
        others: 'Sign out other devices',
        othersTitle: 'Sign out the other devices?',
        othersBody: 'Their data stays on them; they only stop backing up.',
        othersDone: 'The other devices are signed out.',
        security: 'Sign-in',
        password: 'Change password',
        newCode: 'New recovery code',
        signOut: 'Sign out',
        signOutTitle: 'Sign out of the account?',
        signOutBody: 'The data on this device stays, and so does the backup on the server. Backing up only stops.',
        signOutPending: 'Your latest changes are not backed up yet. They stay only on this device.',
        signedOut: 'Signed out. The data on this device stayed.',
        remove: 'Delete account',
        loadFailed: 'Versions and devices cannot be loaded now. {reason}',
        retry: 'Try again'
      },
      password: {
        title: 'Change password',
        lead: 'Other devices are signed out. The recovery code stays the same.',
        submit: 'Change password',
        done: 'The password is changed.'
      },
      newCode: {
        title: 'New recovery code',
        lead: 'The old code stops working. Enter your password to confirm.',
        submit: 'Make a new code'
      },
      remove: {
        title: 'Delete account',
        lead: 'Deletes the account and every backup on the server. This cannot be undone. The data on this device stays.',
        copy: 'It is gone from the second copy on the same server within about 8 days.',
        typeLabel: 'Type {word} to confirm',
        submit: 'Delete the account and backups',
        done: 'The account and its backups on the server are deleted. The data on this device stayed.'
      },
      back: 'Back',
      state: {
        off: 'No account', saved: 'Synced', waiting: 'Waiting to be sent', saving: 'Syncing', offline: 'Server asleep', error: 'Needs attention',
        hold: 'Waiting for you', empty: 'Nothing to back up', signedOut: 'Signed out'
      },
      text: {
        off: 'No account is signed in; your data is only on this device.',
        saved: 'Your data is stored on the server, last {when}.',
        savedNoTime: 'Everything is stored on the server.',
        waiting: 'Your changes will be sent in a moment.',
        saving: 'Syncing now.',
        offline: 'The backup server is asleep or unreachable. Your data is safe on this device and will be sent later on its own.',
        hold: 'Your backup is on the server. Decide whether to restore it here. Until then nothing is backed up and nothing is overwritten.',
        empty: 'Your first run, recovery entry or plan will be backed up on its own.',
        signedOut: 'Sign in again so that backups can go on. The data on this device stayed.'
      },
      toast: {
        merged: 'Changes from your other device are here. {detail}',
        runsRemoved: { one: '{n} run removed that was deleted elsewhere.', other: '{n} runs removed that were deleted elsewhere.' },
        notRemoved: 'Signed out, but the sign-in could not be deleted from the device storage. VEYVO will not use it and tries to delete it again at the next start.',
        otherAccount: 'This backup belongs to another sign-in, so nothing was restored.',
        saved: 'Synced.',
        unchanged: 'Everything is already synced.',
        signedOut: 'The server signed you out. Sign in again so that backups can go on.',
        hold: 'The backup is waiting for your decision.',
        later: 'The account could not be created last time, the server was asleep. Try now?',
        open: 'Open'
      },
      error: {
        offline: 'The backup server is asleep or unreachable (it is usually off from about 22:30 to 6:20, Prague time). Your data is safe on this device. Try again later.',
        server: 'The backup server answered with an error. Your data is safe on this device and it will be tried again.',
        too_many: 'Too many attempts in a row. Try again in a while.',
        signed_out: 'Your sign-in has expired. Sign in again.',
        wrong_login: 'The email or the password is not right.',
        wrong_password: 'The password is not right.',
        wrong_recovery: 'The email or the recovery code is not right.',
        code_invalid: 'This is not a whole recovery code. It has 32 characters.',
        ticket_expired: 'It took too long. Start again.',
        email_invalid: 'This is not an email address.',
        email_taken: 'There already is an account with this email. Sign in, or use another email.',
        password_weak: 'This password cannot be used.',
        consent_missing: 'The server did not accept this version of the consent. Update VEYVO.',
        registration_closed: 'New accounts cannot be created now. Try again later.',
        server_full: 'There is no room on the server now. Your data is safe on this device.',
        conflict: 'Several devices are backing up at once. It will be tried again.',
        later: 'Changes from your other device come in once you close what is open.',
        busy: 'The backup server is busy now. It will be tried again in a while.',
        no_backup: 'This version of the backup is no longer on the server.',
        backup_missing: 'The server lost the file of this backup. The data on this device is fine. Try an older version, or save a new one from here.',
        rolled_back: 'The server offers an older backup than this device has already seen. We restored and overwrote nothing. Choose a version from the list, or save a new one from here.',
        too_large: 'The backup is bigger than the server accepts (3 MB). Save a backup to a file.',
        damaged: 'The backup from the server cannot be opened. We deleted and overwrote nothing. Try an older version, or save a new one from here.',
        newer: 'The backup comes from a newer VEYVO. Update the app first; until then nothing is overwritten.',
        unsupported: 'This device cannot encrypt or open a backup.',
        safety_failed: 'The safety copy before merging could not be saved, so nothing was merged.',
        merge_failed: 'The backup of another device could not be merged. It stays unchanged on the server.',
        host_not_allowed: 'This version of VEYVO may not connect to the backup server.'
      }
    }
  };
  I18n.register('account', MESSAGES);
  const t = (key, params) => app.t('account.' + key, params);

  // ================================================================ engine (no DOM)
  const SECRET = 'veyvo-account';
  const META_KEY = 'veyvo-account-meta';
  const BASE_KEY = 'veyvo-account-base';
  const LATER_KEY = 'veyvo-account-later';      // the guide could not reach the server: the next start reminds once
  const TIMING = Object.freeze({ debounceMs: 10e3, maxWaitMs: 60e3, lookMs: 60e3, lookMaxMs: 10 * 60e3, startMs: 3000, retryMs: 60e3, retryMaxMs: 30 * 60e3, resumeGapMs: 15e3 });
  const MERGES = 3, ECHOES = 3;
  const CHAIN = 2000, BEFORE = 8, PENDING = 3;
  // tried again on its own; every other code waits for the runner or a change
  const TRANSIENT = Object.freeze(['offline', 'busy', 'server', 'too_many', 'server_full', 'conflict', 'safety_failed', 'later']);
  // the server holds something this app must not overwrite: only the runner or a new app version goes on
  const BLOCKED = Object.freeze(['newer', 'damaged', 'rolled_back', 'backup_missing']);

  const isHex = v => typeof v === 'string' && /^[0-9a-f]{16,64}$/.test(v);
  const isRev = v => Number.isInteger(v) && v >= 0;
  function freshMeta() {
    return { v: 1, tag: null, revision: 0, seen: 0, id: null, mark: null, pending: [], before: [], undone: false, hold: null, at: null, hash: null, dirty: false, force: false, out: false, error: null };
  }
  function readMeta(text) {
    let m = null;
    try { m = JSON.parse(text); } catch (e) { m = null; }
    if (!m || m.v !== 1) return null;
    const hex = v => (isHex(v) ? v : null), k = m.mark;
    return {
      v: 1, tag: hex(m.tag), revision: isRev(m.revision) ? m.revision : 0,
      seen: Math.max(isRev(m.seen) ? m.seen : 0, isRev(m.revision) ? m.revision : 0),
      id: hex(m.id), mark: k && Number.isFinite(k.at) && Number.isFinite(k.bytes) ? { at: k.at, bytes: k.bytes } : null,
      pending: (Array.isArray(m.pending) ? m.pending : []).filter(p => p && isHex(p.id) && isHex(p.hash) && isRev(p.base)).map(p => ({ id: p.id, hash: p.hash, base: p.base })).slice(-PENDING),
      before: Array.isArray(m.before) ? m.before.filter(isHex).slice(-BEFORE) : [],
      undone: m.undone === true, hold: m.hold === 'new' || m.hold === 'empty' ? m.hold : null,
      at: typeof m.at === 'string' && Number.isFinite(Date.parse(m.at)) ? m.at : null, hash: hex(m.hash), dirty: m.dirty === true, force: m.force === true, out: m.out === true,
      error: typeof m.error === 'string' && /^[a-z_]{2,40}$/.test(m.error) ? m.error : null
    };
  }

  /** Nothing a backup would be worth: no run, no recovery entry, no plan. */
  function isEmptyState(s) {
    const tr = (s && s.training) || {};
    return !s || (!(s.runHistory || []).length && !(s.recoveryLogs || []).length && !tr.plan && !(tr.history || []).length && !(s.plannedWorkouts || []).length);
  }

  /** The part of an exported backup that counts as a change: no export time, no app version, nothing that belongs to the device (connections, ui). */
  function fingerprint(text) {
    const doc = JSON.parse(text);
    delete doc.exportedAt;
    delete doc.appVersion;
    const s = doc.state || {};
    for (const key of ['strava', 'intervals', 'health', 'ui']) delete s[key];
    return JSON.stringify(doc);
  }

  /** What an Undo would bring back: the data without the pre-0.4 extras, which a restore may have added. */
  function contentOf(text) {
    const doc = JSON.parse(fingerprint(text));
    delete doc.legacy;
    return JSON.stringify(doc);
  }

  /** Two digests of the same content, whatever the order of their entries. */
  function sameDigest(a, b) {
    const sorted = x => (x && typeof x === 'object' && !Array.isArray(x) ? Object.keys(x).sort().reduce((o, k) => { o[k] = sorted(x[k]); return o; }, {}) : x);
    return !!a && !!b && JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
  }

  const coded = (code, extra) => Object.assign(new Error(code), { code }, extra);

  /**
   * createEngine(deps): client (VeyvoAccount.create), secrets { get, set, remove }, storage { get, set }, state(),
   * exportText(version) -> backup text, deletedPain(base, digest, gone), version(), parse(text), merge(parsed, base) -> Promise<{ ok, changed?, error? }> (base: a
   * VeyvoStore.mergeDigest or null), mergeDigest(text), digest(text) -> hex, newId() -> hex, now(), later(fn, ms),
   * cancel(id), random(), mayLook() (optional: may it look for other devices' changes now), event(type) for 'change' | 'signed_out' | 'hold' | 'not_removed'. merge may answer 'ask': the
   * runner decides (hold 'new').
   *
   * Every backup carries a random id and the ids of the backups it was made from, inside the encrypted content. They
   * tell whether the content this device knows is an ancestor of what is on the server now: only then the merge is a
   * three-way one. A server that was restored from an older copy may reuse a revision number, never an id.
   */
  function createEngine(d) {
    let session = null, ready = false, stored = true, generation = 0, epoch = 0;
    let meta = freshMeta();
    let running = null, looking = false, quiet = false, again = false, changed = false;      // looking: the running one only looks; quiet: and nobody waits for it
    let timer = null, timerAt = 0, firstChange = 0, failures = 0, lastTry = 0, lookFails = 0, lastLook = 0, echoes = 0;      // echoes: uploads after a look although nothing was changed here
    let held = new Set(), noting = Promise.resolve();      // fingerprints of the data while a decision is open

    const supported = !!(d.client && d.client.supported);
    function save() { d.storage.set(META_KEY, JSON.stringify(meta)); }
    function emit(type) { d.event(type || 'change'); }
    function patch(p) { meta = Object.assign({}, meta, p); save(); emit(); }
    const see = revision => patch({ revision, seen: Math.max(meta.seen, revision) });
    const tagOf = async key => (await d.digest('veyvo/account-tag|' + key)).slice(0, 16);
    const hashNow = version => d.digest(fingerprint(d.exportText(version === undefined ? null : version)));
    const contentNow = text => d.digest(contentOf(text === undefined ? d.exportText(null) : text));

    // what this device and the server have in common: no content, only ids and short hashes
    function readBase() {
      let b = null;
      try { b = JSON.parse(d.storage.get(BASE_KEY) || 'null'); } catch (e) { b = null; }
      if (!b || b.v !== 1 || b.tag !== meta.tag) return { v: 1, tag: meta.tag, id: null, chain: [], digest: null, gone: [], pending: [] };
      b.pending = Array.isArray(b.pending) ? b.pending : [];
      // the bookkeeping was saved, this record not yet (the app was killed in between): the upload is the base now
      const p = b.id === meta.id ? null : b.pending.find(x => x.id === meta.id);
      return p ? Object.assign(b, { id: p.id, chain: chainOf([b.id].concat(b.chain)), digest: p.digest, gone: p.gone || [], pending: b.pending.filter(x => x !== p) }) : b;
    }
    /** A wipe: no run, log or entry stays recognizable; only the ids of the backups do, so that the history holds together. */
    function clearBase() {
      const b = readBase();
      if (b.digest || b.pending.length || (b.gone && b.gone.length)) writeBase(Object.assign(b, { digest: null, gone: [], pending: [] }));
    }
    function writeBase(b) { d.storage.set(BASE_KEY, b ? JSON.stringify(Object.assign({}, b, { v: 1, tag: meta.tag })) : ''); }
    const chainOf = list => (Array.isArray(list) ? list.filter(isHex).filter((x, i, a) => a.indexOf(x) === i).slice(0, CHAIN) : []);
    /** The content of a revision is known now: { revision, id, chain, digest, hash }. */
    function know(k, more) {
      // the bookkeeping first: readBase makes up for a kill in between
      meta = Object.assign({}, meta, { revision: k.revision, seen: Math.max(meta.seen, k.revision), id: k.id || null, hash: k.hash, mark: k.mark || null, pending: [], force: false }, more || {});
      save();
      writeBase({ id: k.id, chain: chainOf(k.chain), digest: k.digest, gone: k.gone || [], pending: [] });
      emit();
    }

    function stopTimer() { if (timer !== null) d.cancel(timer); timer = null; timerAt = 0; }
    function schedule(ms, reason) {
      stopTimer();
      timerAt = d.now() + ms;
      timer = d.later(() => { timer = null; timerAt = 0; sync({ reason }); }, ms);
    }

    function status() {
      const st = { supported, ready, signedIn: !!session, email: session ? session.email : null, stored, hold: meta.hold, error: meta.error, at: meta.at, revision: meta.revision, dirty: meta.dirty, nextTry: timerAt || null };
      st.state = !session ? (meta.error === 'signed_out' ? 'signedOut' : 'off')
        : meta.hold ? 'hold'
        : running && !quiet ? 'saving'
        : meta.error ? (meta.error === 'offline' ? 'offline' : meta.error === 'busy' || meta.error === 'later' ? 'waiting' : 'error')
        : meta.dirty ? 'waiting'
        : meta.revision === 0 ? (isEmptyState(d.state()) ? 'empty' : 'waiting') : 'saved';
      return st;
    }

    async function keep(s) {
      session = s;
      generation += 1;
      stored = true;
      try { await d.secrets.set(SECRET, A.sessionToText(s)); } catch (e) { stored = false; }
    }
    /** -> true when nothing of the session is left on the device. */
    async function forget() {
      session = null;
      generation += 1;
      stopTimer();
      failures = 0;
      changed = false;
      held = new Set();
      writeBase(null);
      try { await d.secrets.remove(SECRET); return true; } catch (e) { /* try to make it useless */ }
      try { await d.secrets.set(SECRET, '{}'); return true; } catch (e) { return false; }
    }
    function left(removed, m) {
      meta = Object.assign(m, { out: !removed });
      save();
      emit();
      if (!removed) emit('not_removed');
    }
    async function lostSession() {
      const base = d.storage.get(BASE_KEY), tag = meta.tag;
      const removed = await forget();
      // the same account goes on later from what it knows
      if (base && tag === meta.tag) d.storage.set(BASE_KEY, base);
      left(removed, Object.assign({}, meta, { error: 'signed_out' }));
      emit('signed_out');
    }
    /** Runs a signed-in call; a refused session signs this device out (its data stays). */
    async function withSession(fn) {
      const s = session;
      if (!s) throw coded('signed_out');
      try { return await fn(s); } catch (e) {
        if (e && e.code === 'signed_out' && session === s) await lostSession();
        throw e;
      }
    }

    /** A signed-in account: a backup on the server waits for the runner's decision, unless this device knows exactly it. */
    async function adopt(s, revision) {
      const tag = await tagOf(s.key), same = meta.tag === tag, now = Number.isInteger(revision) && revision > 0 ? revision : 0;
      const known = same && !meta.hold && meta.hash && !(now > meta.revision);
      const seen = same ? meta.seen : 0;
      // an account that forgot what this device has seen is not a new account: the first upload says 'rolled_back'
      meta = known ? Object.assign({}, meta, { error: null })
        : Object.assign(freshMeta(), { tag, revision: now || seen, seen: Math.max(seen, now), hold: now || seen ? 'new' : null });
      if (!known) writeBase(null);
      await keep(s);
      // a secret that could not be replaced may still hold an older session: it is not used
      meta = Object.assign({}, meta, { out: !stored });
      changed = false;
      held = new Set();
      save();
      emit();
      if (meta.hold) note();
      else if (!holdIfEmpty()) sync({ reason: 'signin' });
    }

    /** While a decision is open: what the data on this device looks like (an Undo back to it asks again). */
    function note() {
      const gen = generation, text = d.exportText(null);
      noting = noting.then(() => contentNow(text)).then(h => { if (gen === generation) held.add(h); }, () => { /* not noted */ });
    }
    function holdAgain() {
      stopTimer();
      held = new Set();
      patch({ hold: 'new', undone: false, error: null });
      note();
      emit('hold');
    }
    /**
     * The runner takes back a restore, a merge decision or an automatic merge (called by that Undo itself, right before
     * the data goes back): nothing is uploaded before a new decision, and what is on its way changes nothing here.
     */
    function undone() {
      epoch += 1;
      if (meta.revision === 0 || meta.hold === 'new') return;
      if (session) holdAgain(); else patch({ hold: 'new' });
    }

    /** This device lost its data and the server has a backup: nothing is uploaded over it (also while signed out). */
    function holdIfEmpty() {
      if (!isEmptyState(d.state())) return false;
      // "Smazat všechna data" leaves no trace of the runs either
      clearBase();
      if (meta.hold || meta.revision === 0) return false;
      stopTimer();
      patch({ hold: 'empty' });
      return true;
    }
    /** Undo of a wipe: the same content as the last backup needs no decision. */
    async function liftEmptyHold() {
      if (meta.hold !== 'empty' || isEmptyState(d.state())) return;
      const gen = generation, hash = await hashNow();
      if (gen !== generation || meta.hold !== 'empty') return;
      if (hash === meta.hash) patch({ hold: null, dirty: false });
      else if (session) emit('hold');
    }
    /** A session without bookkeeping (cleared storage): the server says whether there is something to decide. */
    async function checkNewHold() {
      if (!session || meta.hold !== 'new' || meta.revision > 0) return;
      const gen = generation;
      try {
        const a = await withSession(s => d.client.account(s));
        if (gen !== generation || meta.hold !== 'new') return;
        if (a.revision > 0) { see(a.revision); emit('hold'); } else { patch({ hold: null }); sync({ reason: 'signin' }); }
      } catch (e) { /* the next start or return to the app asks again */ }
    }

    const mayLook = () => !!d.mayLook && !!d.mayLook();
    /** Looks for changes of the other devices again and again; less often while the server sleeps. */
    function watch() {
      d.later(() => {
        // two devices that answer each other again and again (another version) must not do it every minute
        const gap = Math.min(TIMING.lookMaxMs, TIMING.lookMs * Math.pow(2, echoes > ECHOES ? 10 : lookFails)), since = d.now() - lastLook;
        if ((since < 0 || since >= gap) && session && !meta.hold && !running && timer === null && !failures && BLOCKED.indexOf(meta.error) < 0 && mayLook()) sync({ reason: 'look', look: true });
        watch();
      }, TIMING.lookMs);
    }

    async function start() {
      if (!supported) { ready = true; emit(); return; }
      if (d.mayLook) watch();
      const saved = readMeta(d.storage.get(META_KEY));
      let text = null;
      try { text = await d.secrets.get(SECRET); } catch (e) { text = null; }
      let s = text ? A.sessionFromText(text) : null;
      meta = saved || freshMeta();
      if (meta.out) {
        // signed out, but the sign-in could not be deleted then: it is not used, and it is deleted now
        const old = s;
        s = null;
        if (old) d.client.logout(old).catch(() => { /* asleep: it ends on its own */ });
        try { await d.secrets.remove(SECRET); patch({ out: false }); } catch (e) { /* the next start tries again */ }
      }
      if (s) {
        const tag = await tagOf(s.key);
        if (!saved || saved.tag !== tag) meta = Object.assign(freshMeta(), { tag, hold: 'new' });
        session = s;
        if (meta.error === 'signed_out') meta.error = null;
      } else if (meta.revision > 0) meta.error = 'signed_out';   // the sign-in is gone (a reset secret store, a restored phone)
      ready = true;
      emit();
      holdIfEmpty();
      if (!session) return;
      // killed right after an Undo: the data is as it was before the decision
      if (!meta.hold && meta.undone && meta.before.length && meta.before.indexOf(await contentNow()) >= 0) { holdAgain(); return; }
      if (meta.hold === 'new') { note(); checkNewHold(); return; }
      if (!meta.hold) schedule(TIMING.startMs, 'start');
    }

    /** The data changed (app.on('state')). reason: what changed it. */
    function touch(reason) {
      const lost = holdIfEmpty();
      if (meta.hold) {
        if (meta.hold === 'empty' && !lost) liftEmptyHold();
        else if (meta.hold === 'new' && session) note();
        return;
      }
      if (!session) return;
      if (reason !== 'account-merge') echoes = 0;
      if (meta.before.length && reason === 'undo') patch({ undone: true });
      changed = true;
      if (!meta.dirty) patch({ dirty: true });
      if (BLOCKED.indexOf(meta.error) >= 0 || running || failures) return;
      const now = d.now();
      if (timer === null || !firstChange) firstChange = now;
      schedule(Math.max(0, Math.min(TIMING.debounceMs, firstChange + TIMING.maxWaitMs - now)), 'change');
    }
    /** The app goes to the background or closes. */
    function hide() { if (session && !meta.hold && !failures && BLOCKED.indexOf(meta.error) < 0 && (!running || looking)) sync({ reason: 'hide' }); }
    /** The app is back, or the phone is online again. */
    function resume() {
      if (!session) return;
      if (meta.hold === 'new') { checkNewHold(); return; }
      if (meta.hold || running || !(meta.dirty || meta.error || mayLook()) || (meta.error && TRANSIENT.indexOf(meta.error) < 0)) return;
      if ((meta.error === 'too_many' || meta.error === 'busy') && timer !== null) return;
      // a clock that went back does not count as "just tried"
      const since = d.now() - lastTry;
      if (since >= 0 && since < TIMING.resumeGapMs) return;
      if (failures || meta.error) sync({ reason: 'resume' });
      else if (!meta.dirty) sync({ reason: 'resume', look: true });
      else if (timer === null) schedule(TIMING.startMs, 'resume');
    }

    /** sync({ reason, manual }) -> Promise<{ ok, code?, unchanged? }>: one at a time, never rejects. */
    function sync(options) {
      const o = Object.assign({}, options);
      if (!session) return Promise.resolve({ ok: false, code: 'signed_out' });
      if (meta.hold) return Promise.resolve({ ok: false, code: 'undecided' });
      // a look in between is waited for: the answer to "sync now" or to a change is not "nothing new elsewhere"
      if (running) {
        if (looking && !o.look) { if (quiet) { quiet = false; emit(); } return running.then(() => sync(o)); }
        again = true;
        return running;
      }
      stopTimer();
      firstChange = 0;
      const gen = generation;
      if (o.reason === 'start' && mayLook()) o.look = true;
      looking = !!o.look;
      if (looking) lastLook = d.now();
      quiet = looking && !meta.dirty && !meta.error;
      running = attempt(o, gen).catch(e => ({ ok: false, code: (e && e.code) || 'server' })).then(r => {
        running = null;
        looking = false;
        quiet = false;
        if (r.ok) lookFails = 0; else if (o.look && r.code !== 'later') lookFails += 1;
        const more = again || changed;
        again = false;
        if (gen === generation && session && !meta.hold) {
          if (r.ok && more) schedule(TIMING.debounceMs, 'change');
          else if (!r.ok && r.quiet) { if (changed) schedule(TIMING.debounceMs, 'change'); }
          else if (!r.ok && TRANSIENT.indexOf(r.code) >= 0) {
            failures += 1;
            const wait = Math.min(TIMING.retryMaxMs, TIMING.retryMs * Math.pow(2, failures - 1)) * (0.8 + 0.2 * d.random());
            // as long as the server asks, and not all devices at the same moment
            schedule(Math.max(wait, Math.min(3600, Number(r.retryAfter) || 0) * 1000 * (1 + 0.25 * d.random())), 'retry');
          }
        }
        emit();
        return r;
      });
      emit();
      return running;
    }

    async function attempt(o, gen) {
      const s = session, era = epoch, stale = () => gen !== generation || era !== epoch;
      const stop = { ok: false, code: 'stale' };
      let nothing = false;            // nothing of this device is waiting to be sent
      lastTry = d.now();
      try {
        changed = false;
        if (isEmptyState(d.state())) {
          if (!holdIfEmpty()) {
            nothing = true;
            // the first data of a new account came from another device: the runner is asked, as after a sign-in
            if (o.look) {
              const first = await d.client.account(s);
              if (stale()) return stop;
              if (first.revision > 0) { see(first.revision); holdAgain(); return { ok: false, code: 'undecided' }; }
            }
            patch({ dirty: changed, error: null });
          }
          failures = 0;
          return { ok: true, empty: true };
        }
        const version = await d.version();
        let text = d.exportText(version), hash = await d.digest(fingerprint(text));
        if (stale()) return stop;
        if (meta.undone) patch({ undone: false });
        const done = more => { failures = 0; patch({ dirty: changed, error: null }); return Object.assign({ ok: true }, more); };
        // the content of the last backup; while an upload has no answer, nobody knows what the server holds
        nothing = hash === meta.hash && !meta.pending.length;
        if (nothing && !o.manual && !o.look) return done({ unchanged: true });

        const server = await d.client.account(s);
        if (stale()) return stop;
        if (server.revision < meta.revision) throw coded('rolled_back');
        let merge = server.revision > meta.revision;
        // after the runner's own decision about this very revision there is nothing to compare
        if (!merge && meta.revision > 0 && !meta.force) {
          const there = await check(s, server, !!o.manual && hash === meta.hash);
          if (stale()) return stop;
          if (there === 'other') merge = true;
          else if (there === 'same' && hash === meta.hash && !meta.pending.length) return done({ unchanged: true });
        }
        for (let merges = 0; ;) {
          if (merge) {
            if (++merges > MERGES) throw coded('conflict');
            await takeOver(s, stale, o);
            if (stale()) return stop;
            if (holdIfEmpty()) return { ok: true, empty: true };
            changed = false;
            text = d.exportText(version);
            hash = await d.digest(fingerprint(text));
            if (stale()) return stop;
            // nothing of this device is missing on the server
            if (hash === meta.hash) {
              const row = rowOf(server, meta.revision);
              patch(Object.assign({ at: new Date(d.now()).toISOString() }, row && Number.isFinite(row.createdAt) ? { mark: { at: row.createdAt, bytes: row.bytes } } : null));
              return done({ merged: true });
            }
            merge = false;
            // the same content written differently (order, old extras) is no answer to the other device
            if (nothing && sameDigest(d.mergeDigest(text), readBase().digest)) { patch({ hash }); return done({ merged: true }); }
            if (o.look && nothing) echoes += 1;
          }
          const base = readBase(), id = d.newId(), digest = d.mergeDigest(text);
          const chain = chainOf([meta.id].concat(base.chain)), gone = d.deletedPain(base.id === meta.id ? base.digest : null, digest, base.gone);
          // written down before it is sent: an answer that never comes must not look like somebody else's backup
          // (an earlier one may still arrive late, so the last few are kept)
          writeBase(Object.assign({}, base, { pending: base.pending.concat([{ id, digest, gone }]).slice(-PENDING) }));
          patch({ pending: meta.pending.concat([{ id, hash, base: meta.revision }]).slice(-PENDING) });
          let up = null;
          try { up = await d.client.upload(s, text, { baseRevision: meta.revision, appVersion: version, id, parents: chain, gone }); } catch (e) {
            if (!e || e.code !== 'conflict' || stale()) throw e;
            merge = true;
            continue;
          }
          if (stale()) return stop;
          failures = 0;
          know({ revision: up.revision, id, chain, digest, gone, hash }, { at: new Date(d.now()).toISOString(), dirty: changed, error: null });
          await markOf(s, up.revision, stale);
          return { ok: true };
        }
      } catch (e) {
        const code = (e && e.code) || 'server';
        if (stale()) return stop;
        if (code === 'signed_out') { await lostSession(); return { ok: false, code }; }
        if (code === 'undecided') return { ok: false, code };
        // a look that got no answer: nothing of this device waits, the next look asks again
        if (o.look && nothing && TRANSIENT.indexOf(code) >= 0) { if (meta.dirty && !changed) patch({ dirty: false }); return { ok: false, code, quiet: true }; }
        patch({ dirty: code !== 'later' || !nothing || changed, error: I18n.has('account.error.' + code) ? code : 'server' });
        return { ok: false, code: I18n.has('account.error.' + code) ? code : 'server', retryAfter: e && e.retryAfter };
      }
    }

    const rowOf = (a, revision) => (Array.isArray(a.backups) ? a.backups : []).find(b => b.revision === revision) || null;
    /** The time and the size the server gave the newest backup: cheap to compare before the next upload. */
    async function markOf(s, revision, stale) {
      try {
        const row = rowOf(await d.client.account(s), revision);
        if (!stale() && row && meta.revision === revision && Number.isFinite(row.createdAt)) patch({ mark: { at: row.createdAt, bytes: row.bytes } });
      } catch (e) { /* the next upload compares the content */ }
    }
    /** Is the newest backup of the server the one this device knows? 'same' | 'other' | 'lost' (its file is gone). */
    async function check(s, server, thorough) {
      const row = rowOf(server, meta.revision);
      if (!thorough && row && meta.mark && row.createdAt === meta.mark.at && row.bytes === meta.mark.bytes) return 'same';
      let b;
      try { b = await d.client.download(s, meta.revision); } catch (e) {
        if (e && ['backup_missing', 'no_backup', 'damaged'].indexOf(e.code) >= 0 && meta.hash) return 'lost';
        throw e;
      }
      const same = meta.id ? b.id === meta.id : !!meta.hash && (await d.digest(fingerprint(b.text))) === meta.hash;
      if (same && row && Number.isFinite(row.createdAt)) patch({ mark: { at: row.createdAt, bytes: row.bytes } });
      return same ? 'same' : 'other';
    }

    /** Two histories that are one from now on: the ids of both. */
    function both(parents) { return chainOf(parents.slice(0, CHAIN * 3 / 4).concat([meta.id], readBase().chain)); }
    /** Somebody else wrote: the newest backup is merged into this device, and is what both know from now on. */
    async function takeOver(s, stale, o) {
      const fail = code => { throw coded(code); };
      let b;
      try { b = await d.client.download(s, undefined, { minRevision: meta.seen }); } catch (e) { throw e && e.code === 'no_backup' ? coded('backup_missing') : e; }
      if (stale()) fail('stale');
      const parsed = d.parse(b.text);
      if (!parsed.ok) fail(parsed.error === 'schema-newer' ? 'newer' : 'damaged');
      const parents = chainOf(b.parents), known = id => !!id && (b.id === id || parents.indexOf(id) >= 0);
      let base = readBase();
      // an upload without an answer arrived after all (the newest one of them counts)
      const p = meta.pending.slice().reverse().find(x => known(x.id) && base.pending.some(y => y.id === x.id));
      if (p) {
        patch({ id: p.id, hash: p.hash, pending: [] });
        base = readBase();
        writeBase(base);
      }
      const theirs = { revision: b.revision, id: b.id || null, chain: parents, digest: d.mergeDigest(b.text), gone: b.gone || [], hash: await d.digest(fingerprint(b.text)) };
      if (stale()) fail('stale');
      if (b.id && b.id === meta.id) { know(theirs); return; }
      let digest = null;
      if (known(meta.id)) {
        if (base.id === meta.id && d.isDigest(base.digest)) digest = base.digest;
        else {
          // the bookkeeping is gone or of an older form: the server may still keep the content both started from
          try { const old = await d.client.download(s, meta.revision); if (old.id === meta.id) digest = d.mergeDigest(old.text); } catch (e) { if (e && e.code === 'signed_out') throw e; }
          if (stale()) fail('stale');
        }
      }
      const ask = () => { if (!stale()) { see(b.revision); holdAgain(); } fail('undecided'); };
      if (!digest) {
        // nothing tells what was deleted or changed where: only the runner can say (unless it is the same anyway)
        const same = (await hashNow()) === theirs.hash;
        if (stale()) fail('stale');
        if (!same) ask();
        know(Object.assign(theirs, { chain: both(parents) }));
        return;
      }
      const before = await contentNow();
      if (stale()) fail('stale');
      const m = await d.merge(parsed, digest, theirs.gone, { stale, look: !!o.look, manual: !!o.manual });
      if (stale()) fail('stale');
      if (!m.ok && m.error === 'ask') ask();
      if (!m.ok) fail(['safety_failed', 'conflict', 'later'].indexOf(m.error) >= 0 ? m.error : 'merge_failed');
      if (stale()) fail('stale');
      // an Undo of this merge asks again; the Undo of an earlier one is not offered any more
      know(theirs, m.changed ? { before: [before] } : {});
    }

    return {
      TIMING, supported, status, start, touch, undone, hide, resume, sync,
      /** Changes with every sign-in and sign-out: what was opened for one account must not be used for another. */
      mark: () => generation + '|' + (session ? meta.tag : ''),
      async register(input) {
        const r = await d.client.register(input);
        await adopt(r.session, r.revision);
        return { recoveryCode: r.recoveryCode };
      },
      async login(input) { const r = await d.client.login(input); await adopt(r.session, r.revision); },
      async recover(input) {
        const r = await d.client.recover(input);
        await adopt(r.session, r.revision);
        return { recoveryCode: r.recoveryCode };
      },
      account: () => withSession(s => d.client.account(s)),
      changePassword: input => withSession(s => d.client.changePassword(s, input)),
      newRecoveryCode: input => withSession(s => d.client.newRecoveryCode(s, input)),
      logoutOthers: () => withSession(s => d.client.logoutOthers(s)),
      /** -> { text, revision, createdAt, device, id, parents }. The newest one must not be older than what this device has seen. */
      download: revision => withSession(s => (revision === undefined ? d.client.download(s, undefined, { minRevision: meta.seen }) : d.client.download(s, revision))),
      /**
       * The runner decided about the backup on the server: 'restored' (the device now holds exactly it), 'replace' (it
       * holds an older version), 'merge' or 'keep' (this device's data as a new version). options: { reset, backup } (backup: the downloaded one of that revision, when it is at hand).
       */
      async decide(how, revision, createdAt, options) {
        const o = options || {}, s = session, gen = generation, era = epoch;
        if (!s) return;
        const to = Number.isInteger(revision) ? revision : meta.revision, text = d.exportText(null);
        let b = o.backup && o.backup.revision === to ? o.backup : null;
        if (!b && to > 0) { try { b = await d.client.download(s, to); } catch (e) { b = null; } }
        await noting;
        const hash = await d.digest(fingerprint(text)), content = await contentNow(text), now = await hashNow();
        // signed out meanwhile, or an Undo was quicker: nothing is decided
        if (gen !== generation || era !== epoch) return;
        const digest = b ? d.mergeDigest(b.text) : how === 'restored' ? d.mergeDigest(text) : null;
        // an Undo back to the data from before asks again; keeping this device's data is no such thing
        const before = how === 'keep' ? [] : Array.from(held).filter(h => h !== content).slice(-BEFORE);
        held = new Set();
        failures = 0;
        changed = false;
        stopTimer();
        // after "the server offers something older" the runner's choice sets what counts as seen
        const seen = Math.max(to, meta.error === 'rolled_back' || o.reset ? 0 : meta.seen);
        know({ revision: to, id: b && isHex(b.id) ? b.id : null, chain: how === 'merge' || how === 'keep' ? both(b ? b.parents : []) : b ? b.parents : [], digest, gone: b ? b.gone : [], hash: how === 'restored' ? hash : null },
          { seen, hold: null, error: null, before, force: how !== 'restored', dirty: how !== 'restored' || now !== hash, at: createdAt > 0 && createdAt < 8e15 ? new Date(createdAt).toISOString() : meta.at });
        if (how !== 'restored') sync({ reason: 'decided' });
      },
      async signOut() {
        const s = session, known = { tag: meta.tag, seen: meta.seen };
        const removed = await forget();
        // what this device has seen stays known for the next sign-in to the same account
        left(removed, Object.assign(freshMeta(), known));
        if (s) { try { await d.client.logout(s); } catch (e) { /* asleep: the session ends on its own after a year unused */ } }
      },
      async remove(input) {
        await withSession(s => d.client.remove(s, input));
        left(await forget(), freshMeta());
      }
    };
  }

  // ================================================================ the engine of this app
  const listeners = [];
  function on(cb) {
    listeners.push(cb);
    return () => { const i = listeners.indexOf(cb); if (i >= 0) listeners.splice(i, 1); };
  }
  let holdToast = false;
  function onEvent(type) {
    if (type === 'signed_out') app.toast(t('toast.signedOut'), { kind: 'info', action: { label: t('signIn.open'), run: () => app.dialogs.open('account', { mode: 'signIn' }) } });
    else if (type === 'not_removed') app.toast(t('toast.notRemoved'), { kind: 'error', duration: 12000 });
    else if (type === 'hold' && !holdToast && !view) {
      holdToast = true;
      app.toast(t('toast.hold'), { kind: 'info', duration: 10000, action: { label: t('toast.open'), run: () => app.dialogs.open('account', { mode: 'main' }) } });
    }
    listeners.slice().forEach(cb => { try { cb(); } catch (err) { console.error('VeyvoUI.account listener', err); } });
  }

  async function digest(text) {
    const bytes = new Uint8Array(await root.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
    return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  }
  function exportText(version) {
    return Store.exportBackup(app.state(), app.storage.get(Store.NUTRITION_KEY), { appVersion: version, exportedAt: new Date(), legacy: app.storage.get(Store.LEGACY_BACKUP_KEY) });
  }
  /**
   * safeMerge({ state, nutrition }, parsed, base, { today, valid, gone }) -> VeyvoStore.mergeThreeWay, but never a plan that
   * only came out of the mixture: when both sides are fine and the result is not (valid(state)), the plan with what
   * belongs to it comes from one side, and as the last resort the training data stays this device's (the merged
   * health answers always count). Pure.
   */
  function safeMerge(ours, parsed, base, options) {
    const o = options || {}, valid = o.valid || (() => true);
    const r = Store.mergeThreeWay(ours, parsed, base, { today: o.today, gone: o.gone });
    if (!r.ok || valid(r.state) || !valid(Store.migrate(ours.state)) || !valid(parsed.state)) return r;
    const whole = Store.mergeThreeWay(ours, parsed, base, { today: o.today, gone: o.gone, atomic: true });
    if (whole.ok && valid(whole.state)) return whole;
    const mine = Store.migrate(ours.state);
    return Object.assign({}, r, { state: Object.assign({}, r.state, { training: Object.assign({}, mine.training, { safety: r.state.training.safety }) }) });
  }
  /** Another device lost most of the runs or logs, or the plan: nothing is deleted here without a decision. */
  function looksLikeLoss(stats, runs, logs) {
    return (stats.removed >= 3 && stats.removed > runs / 2) || (stats.logsRemoved >= 10 && stats.logsRemoved > (logs || 0) / 2) || stats.planLost === true;
  }
  function validState(state) {
    try {
      const x = app.deriveFrom(state, app.today());
      return !x.planError && !(x.planCheck && x.planCheck.ok === false);
    } catch (err) { return false; }
  }
  /** Another device's backup into this one: nothing new changes nothing, else a safety copy first and one Undo. */
  async function mergeRemote(parsed, base, gone, options) {
    const o = options || {}, stale = o.stale || (() => false);
    // what the runner is typing must not be based on data that changed under it
    const occupied = () => (o.manual ? app.dialogs.isBusy() : app.dialogs.isOpen());
    const nutritionRaw = () => app.storage.get(Store.NUTRITION_KEY);
    const merge = () => safeMerge({ state: app.state(), nutrition: nutritionRaw() }, parsed, base, { today: app.today(), valid: validState, gone });
    const keepsNutrition = r => JSON.stringify(r.nutrition) === JSON.stringify(Store.parseNutrition(nutritionRaw()));
    const same = r => JSON.stringify(r.state) === JSON.stringify(Store.migrate(app.state())) && keepsNutrition(r);
    let r = merge();
    if (!r.ok) return { ok: false, error: 'merge_failed' };
    if (same(r)) return { ok: true };
    if (looksLikeLoss(r.stats, app.state().runHistory.length, app.state().recoveryLogs.length)) return { ok: false, error: 'ask' };
    // an Undo that is still offered must not take the merge back with it, nor be replaced by its toast
    if (!(await app.undoIdle(o.look ? 0 : 20000)) || occupied()) return { ok: false, error: 'later' };
    if (stale()) return { ok: false, error: 'stale' };
    const copy = await S().safetySnapshot(app.state(), nutritionRaw(), 'merge');
    if (copy.supported && !copy.ok) return { ok: false, error: 'safety_failed' };
    if (stale()) return { ok: false, error: 'stale' };
    if (occupied()) return { ok: false, error: 'later' };
    r = merge();
    if (!r.ok) return { ok: false, error: 'merge_failed' };
    if (same(r)) return { ok: true };
    const st = r.stats, n = k => (st[k] ? app.t({ added: 'store.notice.runsAdded', updated: 'store.notice.runsUpdated', removed: 'account.toast.runsRemoved' }[k], { n: st[k] }) : null);
    const detail = ['added', 'updated', 'removed'].map(n).filter(Boolean).join(' ');
    const done = S().applyState(r.state, keepsNutrition(r) ? undefined : r.nutrition, { reason: 'account-merge', toast: t('toast.merged', { detail }), legacy: parsed, onUndo: () => engine.undone() });
    return done.ok ? { ok: true, changed: true } : { ok: false, error: 'merge_failed' };
  }

  /** What the other devices of the account see: 'Pixel 8', 'iPhone', 'Windows'. */
  function deviceName(kind, userAgent) {
    if (kind === 'ios') return 'iPhone';
    if (kind === 'desktop') return /Windows/i.test(userAgent) ? 'Windows' : 'VEYVO';
    if (kind === 'android') {
      const m = /Android [\d.]+; ([^;)]+?)(?: Build\/[^;)]*)?[;)]/.exec(userAgent || '');
      const model = m ? m[1].replace(/[^\x20-\x7e]/g, '').trim().slice(0, 40) : '';
      return model && model !== 'K' && model !== 'wv' ? model : 'Android';
    }
    return 'VEYVO';
  }

  function makeEngine() {
    const p = P();
    const usable = !!(p && p.supports && p.supports.http && p.secrets && p.secrets.supported);
    const client = A.create({ http: usable ? r => P().http(r) : null, crypto: root.crypto, device: deviceName(p && p.kind, (root.navigator && root.navigator.userAgent) || '') });
    return createEngine({
      client, secrets: { get: n => P().secrets.get(n), set: (n, v) => P().secrets.set(n, v), remove: n => P().secrets.remove(n) },
      storage: { get: app.storage.get, set: app.storage.set }, state: () => app.state(), exportText, version: () => P().version().catch(() => null),
      parse: text => Store.parseBackup(text), merge: mergeRemote, mergeDigest: text => { const x = Store.parseBackup(text); return x.ok ? Store.mergeDigest(x.state, x.nutrition) : null; },
      deletedPain: Store.deletedPain, isDigest: Store.isMergeDigest,
      newId: () => Array.from(root.crypto.getRandomValues(new Uint8Array(8)), b => b.toString(16).padStart(2, '0')).join(''), digest, now: () => Date.now(), later: (fn, ms) => setTimeout(fn, ms), cancel: id => clearTimeout(id),
      random: Math.random, mayLook: () => !root.document.hidden && root.navigator.onLine !== false && !app.dialogs.isOpen(), event: onEvent
    });
  }
  const engine = makeEngine();

  app.on('ready', () => {
    engine.start().then(remindLater);
    if (!engine.supported) return;
    const doc = root.document;
    // the last dialog closed: what waited for it comes in now
    app.on('dialog', ev => {
      if (!ev || ev.count !== 0) return;
      if (engine.status().error === 'later') engine.sync({ reason: 'resume', look: true }); else engine.resume();
    });
    app.on('state', ev => engine.touch((ev && ev.reason) || 'change'));
    doc.addEventListener('visibilitychange', () => { if (doc.hidden) engine.hide(); else engine.resume(); });
    root.addEventListener('pagehide', () => engine.hide());
    root.addEventListener('focus', () => engine.resume());
    root.addEventListener('online', () => engine.resume());
  });

  function remindLater() {
    if (app.storage.get(LATER_KEY) !== '1') return;
    if (engine.status().signedIn || !engine.supported) { app.storage.set(LATER_KEY, ''); return; }
    // the guide comes first; it offers the account itself
    if (!app.state().profile.onboarded) return;
    app.storage.set(LATER_KEY, '');
    app.toast(t('toast.later'), { kind: 'info', duration: 10000, action: { label: t('create.open'), run: () => app.dialogs.open('account', { mode: 'create' }) } });
  }

  async function backupNow() {
    const r = await engine.sync({ manual: true, reason: 'manual' });
    if (r.ok && !r.empty) app.toast(t(r.unchanged ? 'toast.unchanged' : 'toast.saved'), { kind: 'success' });
    else if (!r.ok && r.code === 'offline') app.toast(t('text.offline'), { kind: 'info', icon: 'moon', duration: 9000 });
    else if (!r.ok && r.code !== 'signed_out' && r.code !== 'stale') app.toast(errorText(r), { kind: 'error' });
    return r;
  }

  // ================================================================ texts of a state
  const CHIP = Object.freeze({
    off: [null, 'lock'], saved: ['good', 'check-circle'], waiting: ['cool', 'clock'], saving: ['cool', 'refresh'], offline: ['cool', 'moon'],
    error: ['danger', 'warning'], hold: ['warn', 'info'], empty: [null, 'info'], signedOut: ['warn', 'warning']
  });
  function chip(st) { const c = CHIP[st.state] || CHIP.off; return { kind: c[0], icon: c[1], label: t('state.' + st.state) }; }
  const whenOf = at => S().whenText(at);
  /** A time in ms (from a server or a backup, so maybe missing). */
  const isTime = ms => Number.isFinite(ms) && ms > 0 && ms < 8e15;
  const whenMs = ms => (isTime(ms) ? whenOf(new Date(ms).toISOString()) : null) || Format.EMPTY;
  function statusText(st) {
    if (st.state === 'error' || (st.state === 'waiting' && st.error)) return t('error.' + (I18n.has('account.error.' + st.error) ? st.error : 'server'));
    if (st.state === 'saved') return st.at ? t('text.saved', { when: whenOf(st.at) }) : t('text.savedNoTime');
    return t('text.' + st.state);
  }
  function errorText(err) {
    const code = err && err.code;
    if (code === 'password_weak' && err.problem) return t('strength.' + err.problem, { n: A.PASSWORD_MIN });
    return t('error.' + (code && I18n.has('account.error.' + code) ? code : 'server'));
  }

  // ================================================================ dialog
  let view = null;
  const icon = (name, size) => icons.get(name, size ? { size } : undefined);
  const PAGES = ['intro', 'create', 'signIn', 'recover', 'code', 'restore', 'main', 'password', 'newCode', 'remove'];

  function focusKey(key) {
    const el = view && view.root.querySelector('[data-key="' + key + '"]');
    if (el) el.focus({ preventScroll: false });
  }
  function button(cls, label, o) {
    const opts = o || {};
    return h('button', {
      type: opts.type || 'button', class: ['btn', cls, opts.busy ? 'is-busy' : null], disabled: !!opts.disabled || !!opts.busy, dataset: { key: opts.key || undefined },
      'aria-label': opts.aria || null, onClick: opts.onClick || null
    }, opts.icon ? icon(opts.icon) : null, h('span', label));
  }
  function link(label, key, run) { return h('button.btn-link.acc-link', { type: 'button', dataset: { key }, onClick: run }, h('span', label)); }
  function note(name, text, cls) { return h('p', { class: ['acc-note', cls] }, icon(name, 16), h('span', text)); }
  function busyText() { return view.error ? h('div.callout.callout-danger.acc-error', { role: 'alert' }, icon('warning'), h('div', view.error)) : null; }

  /** Opens another page of the dialog; what was typed on the old one is forgotten. */
  function show(mode, options) {
    const o = options || {};
    if (!view) return;
    const email = view.draft.email;
    view.mode = mode;
    view.draft = { email: o.keepEmail === false ? '' : email || '', password: '', current: '', code: '', word: '', adult: false, health: false };
    view.error = null; view.field = null; view.busy = false; view.reveal = {};
    view.code = o.code || null;
    if (mode !== 'code') view.codeNext = null;
    if (mode === 'main') loadAccount();
    if (mode === 'restore') loadBackup();
    render();
    const first = view.root.querySelector('input:not([type="checkbox"])');
    if (first && !app.isPhone()) first.focus({ preventScroll: true });
    else view.handle.panel.focus({ preventScroll: true });
    view.handle.body.scrollTop = 0;
  }

  function render() {
    const v = view;
    if (!v || !v.handle) return;
    const active = root.document.activeElement;
    const key = active && v.root.contains(active) ? active.getAttribute('data-key') : null;
    let sel = null;
    try { if (key && typeof active.selectionStart === 'number') sel = [active.selectionStart, active.selectionEnd]; } catch (e) { sel = null; }
    const page = { intro, create, signIn, recover, code: codePage, restore: restorePage, main: mainPage, password: passwordPage, newCode: newCodePage, remove: removePage }[v.mode];
    v.handle.setTitle(t(v.mode + '.title'));
    const eyebrow = v.handle.head.querySelector('.eyebrow');
    if (eyebrow) {
      eyebrow.textContent = v.mode === 'code' ? t('code.eyebrow') : t('title');
      eyebrow.hidden = v.mode === 'main';
    }
    dom.mount(v.root, h('div', { class: ['acc-page', 'acc-p-' + v.mode] }, page()));
    if (key) {
      const el = v.root.querySelector('[data-key="' + CSS.escape(key) + '"]');
      if (el && !el.disabled) { el.focus({ preventScroll: true }); if (sel && el.setSelectionRange) { try { el.setSelectionRange(sel[0], sel[1]); } catch (e) { /* no caret in an email field */ } } }
    }
  }

  // ---------------------------------------------------------------- form pieces
  function fieldError(name) { return view.field === name ? view.error : null; }
  function formError() { return view.error && !view.field ? busyText() : null; }
  function input(name, props) {
    return h('input.input', Object.assign({
      type: 'text', value: view.draft[name] || '', dataset: { key: 'acc-' + name }, autocapitalize: 'none', spellcheck: 'false',
      onInput: ev => { view.draft[name] = ev.target.value; if (view.error) { view.error = null; view.field = null; } if (props && props.live) props.live(); }
    }, Object.assign({}, props, { live: undefined })));
  }
  function emailField() {
    return app.components.create('field', {
      label: t('field.email'), id: 'acc-email', hint: view.mode === 'create' ? t('field.emailHint') : null, error: fieldError('email'),
      control: input('email', { type: 'email', autocomplete: 'username', inputmode: 'email', name: 'username', required: true, maxlength: '254' })
    });
  }
  /** A password field with Zobrazit/Skrýt; strength: live feedback from VeyvoAccount.passwordProblem. */
  function passwordField(name, label, o) {
    const opts = o || {};
    const live = h('p.acc-strength', { 'aria-live': 'polite' });
    const paint = () => {
      const p = view.draft[name] || '', mail = view.draft.email || engine.status().email || '';
      const bad = p ? A.passwordProblem(p, mail) : null;
      const ok = p && !bad;
      live.className = 'acc-strength' + (ok ? ' is-ok' : bad && (bad !== 'short' || p.length > 5) ? ' is-bad' : '');
      live.replaceChildren(...(ok ? [icon('check', 14)] : []), h('span', !p ? t('field.passwordHint', { n: A.PASSWORD_MIN }) : bad ? t('strength.' + bad, { n: A.PASSWORD_MIN }) : t(Array.from(p).length >= 16 ? 'strength.strong' : 'strength.ok')));
    };
    const show = !!view.reveal[name];
    const control = input(name, { type: show ? 'text' : 'password', autocomplete: opts.isNew ? 'new-password' : 'current-password', name: opts.isNew ? 'new-password' : 'password', required: true, maxlength: '400', live: opts.isNew ? paint : undefined });
    const reveal = h('button.btn.btn-sm.btn-ghost.acc-reveal', {
      type: 'button', 'aria-pressed': show ? 'true' : 'false', 'aria-label': t(show ? 'field.hideAria' : 'field.showAria'), dataset: { key: 'acc-show-' + name },
      onClick: () => { view.reveal[name] = !show; render(); }
    }, t(show ? 'field.hide' : 'field.show'));
    const field = app.components.create('field', { label, id: 'acc-' + name, control: h('div.acc-secret', control, reveal), error: fieldError(name) });
    if (opts.isNew) {
      paint();
      live.id = 'acc-strength-' + name;
      control.setAttribute('aria-describedby', ((control.getAttribute('aria-describedby') || '') + ' ' + live.id).trim());
      field.append(live);
    }
    return field;
  }
  function form(submit, children) {
    return h('form.acc-form', { novalidate: true, onSubmit: ev => { ev.preventDefault(); if (!view.busy) submit(); } }, children);
  }
  function submitRow(label, o) {
    const opts = o || {};
    return h('div.acc-actions', button(opts.danger ? 'btn-danger-solid' : 'btn-primary', label, { type: 'submit', key: 'acc-submit', busy: view.busy, disabled: opts.disabled }),
      opts.back ? button('btn-ghost', t('back'), { key: 'acc-back', onClick: () => show(opts.back) }) : null);
  }
  const FIELD_OF = { email_invalid: 'email', email_taken: 'email', password_weak: 'password', wrong_password: 'current', code_invalid: 'code' };

  /** Runs a call of a form: busy, then next(result), or the error at its field. */
  async function run(call, next) {
    const v = view;
    v.busy = true; v.error = null; v.field = null;
    render();
    let r;
    try { r = await call(); } catch (err) {
      if (view !== v) return;
      v.busy = false;
      if (err && err.code === 'signed_out' && !engine.status().signedIn && ['password', 'newCode', 'remove', 'main'].indexOf(v.mode) >= 0) { show('signIn'); view.error = errorText(err); render(); return; }
      if (err && err.code === 'offline' && v.from === 'onboarding' && v.mode === 'create') app.storage.set(LATER_KEY, '1');
      v.error = errorText(err);
      const f = FIELD_OF[err && err.code];
      v.field = f && v.root.querySelector('[data-key="acc-' + f + '"]') ? f : null;
      render();
      focusKey(v.field ? 'acc-' + v.field : 'acc-submit');
      return;
    }
    if (view !== v) return;
    v.busy = false;
    next(r);
  }

  // ---------------------------------------------------------------- signed out
  function intro() {
    if (!engine.supported) return [h('p.acc-lead', t('unsupported'))];
    return [
      h('p.acc-lead', t('intro.lead')),
      h('div.acc-points', note('check', t('intro.local')), note('lock', t('intro.encrypted')), note('refresh', t('intro.sync')), note('moon', t('intro.night'))),
      h('div.acc-actions',
        button('btn-primary', t('create.open'), { key: 'acc-to-create', onClick: () => show('create') }),
        button('btn-secondary', t('signIn.open'), { key: 'acc-to-signin', onClick: () => show('signIn') }))
    ];
  }

  function create() {
    const d = view.draft;
    const check = (name, text) => h('label.check-row.acc-check', h('input.check', { type: 'checkbox', checked: d[name], dataset: { key: 'acc-' + name }, onChange: ev => { d[name] = ev.target.checked; if (view.error) { view.error = null; render(); } } }), h('span', text));
    return form(() => {
      if (!A.normalizeEmail(d.email)) return fail('email', t('error.email_invalid'));
      const bad = A.passwordProblem(d.password, d.email);
      if (bad) return fail('password', t('strength.' + bad, { n: A.PASSWORD_MIN }));
      if (!d.adult || !d.health) return fail(null, t('consent.missing'), d.adult ? 'acc-health' : 'acc-adult');
      run(() => engine.register({ email: d.email, password: d.password, adult: d.adult, healthConsent: d.health }), r => openCode(r.recoveryCode, 'main'));
    }, [
      h('p.acc-lead', t('create.lead')),
      emailField(),
      passwordField('password', t('field.password'), { isNew: true }),
      h('div.acc-consents', check('adult', t('consent.adult')), link(t('consent.policy'), 'acc-policy', openPolicy), check('health', t('consent.health'))),
      formError(),
      submitRow(t('create.submit')),
      link(t('create.toSignIn'), 'acc-to-signin', () => show('signIn'))
    ]);
  }
  function fail(field, text, focus) { view.field = field; view.error = text; render(); focusKey(focus || (field ? 'acc-' + field : 'acc-submit')); }
  function openPolicy() { P().openExternal(S().PRIVACY_URL).catch(err => app.toast(app.errorText(err), { kind: 'error' })); }

  function signIn() {
    const d = view.draft;
    return form(() => {
      if (!A.normalizeEmail(d.email)) return fail('email', t('error.email_invalid'));
      run(() => engine.login({ email: d.email, password: d.password }), afterSignIn);
    }, [
      h('p.acc-lead', t('signIn.lead')),
      emailField(),
      passwordField('password', t('field.password')),
      formError(),
      submitRow(t('signIn.submit')),
      h('div.acc-links', link(t('signIn.forgot'), 'acc-to-recover', () => show('recover')), link(t('signIn.toCreate'), 'acc-to-create', () => show('create')))
    ]);
  }
  /** The end of a sign-in: the account page, or back to the guide that opened this dialog. */
  function done() { if (view.from === 'onboarding') view.handle.close(); else show('main'); }
  function afterSignIn() { if (engine.status().hold) show('restore'); else done(); }

  function recover() {
    const d = view.draft;
    return form(() => {
      if (!A.normalizeEmail(d.email)) return fail('email', t('error.email_invalid'));
      if (!A.bytesFromCode(d.code)) return fail('code', t('error.code_invalid'));
      const bad = A.passwordProblem(d.password, d.email);
      if (bad) return fail('password', t('strength.' + bad, { n: A.PASSWORD_MIN }));
      run(() => engine.recover({ email: d.email, code: d.code, password: d.password }), r => openCode(r.recoveryCode, engine.status().hold ? 'restore' : 'main'));
    }, [
      h('p.acc-lead', t('recover.lead')),
      emailField(),
      app.components.create('field', { label: t('field.code'), id: 'acc-code', hint: t('field.codeHint'), error: fieldError('code'), control: input('code', { autocomplete: 'off', class: 'acc-code-input', name: 'recovery-code' }) }),
      passwordField('password', t('field.newPassword'), { isNew: true }),
      formError(),
      submitRow(t('recover.submit'), { back: 'signIn' }),
      note('info', t('recover.lost'), 'acc-faint')
    ]);
  }

  // ---------------------------------------------------------------- recovery code
  function openCode(code, next) {
    show('code', { code });
    view.codeNext = next;
    render();
  }
  function codePage() {
    const code = view.code || '';
    const groups = code.split('-');
    return form(confirmCode, [
      h('p.acc-lead', t('code.lead')),
      h('div.acc-code', { role: 'group', 'aria-label': t('field.code'), dataset: { key: 'acc-code-text' } }, groups.map(g => h('span.acc-code-g.num', g))),
      h('div.acc-actions.acc-actions-row',
        button('btn-secondary', t('code.copy'), { key: 'acc-copy', icon: 'copy', onClick: copyCode }),
        button('btn-secondary', t('code.save'), { key: 'acc-save', icon: 'download', onClick: saveCode })),
      h('div.callout.callout-warn', icon('warning'), h('div', t('code.warning'))),
      engine.status().stored ? null : h('div.callout.callout-warn', icon('warning'), h('div', t('code.notStored'))),
      app.components.create('field', {
        label: t('code.confirm'), id: 'acc-word', hint: t('code.confirmHint'), error: fieldError('word'),
        control: input('word', { autocomplete: 'off', class: 'acc-last4', maxlength: '8', autocapitalize: 'characters' })
      }),
      submitRow(t('code.done'))
    ]);
  }
  const lastFour = text => String(text || '').toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  function confirmCode() {
    if (lastFour(view.draft.word) !== String(view.code).slice(-4)) return fail('word', t('code.wrong'));
    const next = view.codeNext;
    view.leaving = true;
    if (next === 'restore') show('restore'); else done();
    if (view) view.leaving = false;
  }
  async function copyCode() {
    try { await root.navigator.clipboard.writeText(view.code); app.toast(t('code.copied'), { kind: 'success' }); } catch (e) { app.toast(t('code.copyFailed'), { kind: 'error' }); }
  }
  async function saveCode() {
    const text = [t('code.fileTitle'), '', t('code.fileAccount', { email: engine.status().email || '' }), view.code, '', t('code.fileText'), ''].join('\r\n');
    try {
      const r = await P().saveFile({ name: t('code.fileName'), mime: 'text/plain', data: text });
      if (r && r.saved) app.toast(t('code.saved'), { kind: 'success' });
    } catch (err) { app.toast(app.errorText(err), { kind: 'error' }); }
  }

  // ---------------------------------------------------------------- a backup on the server waits for a decision
  async function loadBackup() {
    const v = view;
    v.backup = null; v.backupError = null;
    let b;
    try {
      const got = await engine.download();
      const parsed = Store.parseBackup(got.text);
      if (!parsed.ok) throw Object.assign(new Error(parsed.error), { code: parsed.error === 'schema-newer' ? 'newer' : 'damaged' });
      b = Object.assign({}, got, { parsed, mark: engine.mark() });
    } catch (err) {
      if (view !== v || v.mode !== 'restore') return;
      if (err && err.code === 'signed_out') { show('signIn'); return; }
      v.backupError = err; render(); return;
    }
    if (view !== v || v.mode !== 'restore') return;
    v.backup = b;
    render();
    focusKey('acc-restore');
  }
  // the newest backup of the server cannot be used: an older version, or a new one from here
  const LOST = Object.freeze(['damaged', 'no_backup', 'backup_missing', 'rolled_back']);
  function backupLine(b) {
    const when = whenMs(b.createdAt);
    return b.device ? t('restore.fromDevice', { when, device: b.device }) : t('restore.from', { when });
  }
  function restorePage() {
    const b = view.backup, empty = isEmptyState(app.state()), hold = engine.status().hold;
    const keep = h('button.set-choice', { type: 'button', dataset: { key: 'acc-keep' }, onClick: keepLocal },
      h('span.set-choice-ico', icon('upload')), h('span.set-choice-main', h('span.set-choice-t', t('restore.keep')), h('span.set-choice-d', t('restore.keepText'))));
    const later = button('btn-ghost', t('restore.later'), { key: 'acc-later', onClick: () => (view.from === 'main' ? show('main') : view.handle.close()) });
    if (view.backupError) {
      const code = view.backupError.code;
      return [
        h('div.callout', { class: code === 'offline' ? 'callout-info' : 'callout-danger', role: 'alert' }, icon(code === 'offline' ? 'moon' : 'warning'), h('div', errorText(view.backupError))),
        h('div.acc-actions', button('btn-secondary', t('main.retry'), { key: 'acc-retry', icon: 'refresh', onClick: () => show('restore') }), later),
        LOST.indexOf(code) >= 0 ? h('div.acc-choices', !empty ? keep : null) : null,
        LOST.indexOf(code) >= 0 || code === 'newer' ? link(t('main.versions'), 'acc-to-main', () => show('main')) : null
      ];
    }
    if (!b) return [h('p.acc-lead', { 'aria-live': 'polite' }, t('restore.loading')), app.components.create('skeleton', { lines: 3 })];
    const s = b.parsed.state, plan = S().activePlan(s);
    const stat = (n, label) => h('li', h('b.num', fmt.number(n)), h('span', label));
    const facts = h('div.acc-backup',
      h('p.acc-backup-when', backupLine(b)),
      h('ul.acc-facts', [
        stat(s.runHistory.length, app.t('settings.data.runsLabel', { n: s.runHistory.length })),
        stat(s.recoveryLogs.length, app.t('settings.data.recoveryLabel', { n: s.recoveryLogs.length })),
        plan ? h('li', icon('plan', 18), h('span', t('restore.plan'))) : null]),
      s.profile && s.profile.name ? h('p.acc-faint', s.profile.name + ' · ' + S().goalLabel(s.profile)) : null);
    if (empty) {
      return [
        h('p.acc-lead', t(hold === 'empty' ? 'restore.leadWiped' : 'restore.leadEmpty')), facts,
        formError(),
        h('div.acc-actions', button('btn-primary btn-lg', t('restore.go'), { key: 'acc-restore', icon: 'download', busy: view.busy, onClick: restoreEmpty }), later)
      ];
    }
    return [
      h('p.acc-lead', t(hold === 'empty' ? 'restore.leadWiped' : 'restore.leadData')), facts,
      h('div.acc-choices',
        h('button.set-choice', { type: 'button', dataset: { key: 'acc-restore' }, onClick: () => openPreview(b) },
          h('span.set-choice-ico', icon('download')), h('span.set-choice-main', h('span.set-choice-t', t('restore.choose')), h('span.set-choice-d', t('restore.chooseText')))),
        keep),
      h('div.acc-actions', later)
    ];
  }
  async function restoreEmpty() {
    const v = view, b = v.backup;
    if (!b || v.busy) return;
    // data came in while this page was open (an import, another window): then it is a decision
    if (!isEmptyState(app.state())) { render(); focusKey('acc-restore'); return; }
    if (b.mark !== engine.mark()) { app.toast(t('toast.otherAccount'), { kind: 'error' }); show(firstMode('main')); return; }
    v.busy = true; render();
    const r = await S().replaceParsed(b.parsed, t('restore.done'), () => engine.undone());
    if (r.ok) {
      // the first-run guide is over: the backup brought the profile
      if (!app.state().profile.onboarded) app.update(s => Store.setProfile(s, { onboarded: true }, { today: app.today() }), { reason: 'onboarding' });
      await engine.decide('restored', b.revision, b.createdAt, { backup: b });
    }
    if (view !== v) return;
    v.busy = false;
    if (!r.ok) { render(); return; }
    done();
  }
  /** The import preview of Settings (merge / replace); its choice is the decision about the backup. */
  function openPreview(b, o) {
    const opts = o || {}, mark = engine.mark();
    const applied = how => engine.decide(how === 'replace' && !opts.older ? 'restored' : how, opts.latest || b.revision, opts.older ? undefined : b.createdAt, { reset: !!opts.older, backup: b });
    // the preview belongs to this sign-in: after another one it is refused and closed
    const params = { section: 'data', backupText: b.text, backupName: backupLine(b), backupApplied: applied, backupUndo: () => engine.undone(), backupGuard: () => engine.mark() === mark, backupRefused: t('toast.otherAccount') };
    view.after = () => app.dialogs.open('settings', params);
    view.handle.close();
  }
  async function keepLocal() {
    const v = view, mark = engine.mark();
    const ok = await app.confirm({ title: t('restore.keepTitle'), body: t('restore.keepBody'), confirmLabel: t('restore.keepConfirm') });
    if (!ok || view !== v || mark !== engine.mark()) return;
    let revision = v.backup ? v.backup.revision : null;
    if (revision === null) {
      try { revision = (await engine.account()).revision; } catch (err) { v.error = errorText(err); if (view === v) { v.backupError = err; render(); } return; }
    }
    await engine.decide('keep', revision, undefined, { backup: v.backup || undefined, reset: !!(v.backupError && v.backupError.code === 'rolled_back') });
    if (view === v) done();
  }

  // ---------------------------------------------------------------- signed in
  async function loadAccount() {
    const v = view;
    v.account = null; v.accountError = null;
    let a = null;
    try { a = await engine.account(); } catch (err) {
      if (view !== v || v.mode !== 'main') return;
      if (err && err.code === 'signed_out') { show('signIn'); view.error = errorText(err); render(); return; }
      v.accountError = err; render(); return;
    }
    if (view !== v) return;
    v.account = a;
    if (v.mode === 'main') render();
  }
  function card(id, title, sub, body) {
    return h('section.acc-card', { 'aria-labelledby': 'acc-h-' + id }, h('div.acc-card-head', h('h3.acc-card-title', { id: 'acc-h-' + id }, title), sub ? h('p.acc-faint', sub) : null), body);
  }
  function mainPage() {
    const st = engine.status();
    if (!st.signedIn) return intro();
    const c = chip(st), a = view.account;
    const blocked = BLOCKED.indexOf(st.error) >= 0;
    const out = [
      h('section.acc-status', { class: 'is-' + st.state },
        h('div.acc-status-top', h('p.acc-mail', st.email), h('span.chip', { class: c.kind ? 'chip-' + c.kind : null }, icon(c.icon), h('span', c.label))),
        h('p.acc-status-text', { 'aria-live': 'polite' }, statusText(st)),
        st.at && st.state !== 'saved' ? h('p.acc-faint', t('main.last', { when: whenOf(st.at) })) : null,
        h('div.acc-actions.acc-actions-row',
          st.hold ? button('btn-primary', t('main.decide'), { key: 'acc-decide', onClick: () => { view.from = view.from || 'main'; show('restore'); } })
            : button('btn-primary', t('main.now'), { key: 'acc-now', icon: 'upload', busy: st.state === 'saving', disabled: st.state === 'empty', onClick: async () => { await backupNow(); if (view && view.mode === 'main') { if (engine.status().signedIn) { loadAccount(); render(); } else show('signIn'); } } }),
          ['damaged', 'rolled_back', 'backup_missing'].indexOf(st.error) >= 0 && !st.hold ? button('btn-secondary', t('main.overwrite'), { key: 'acc-overwrite', onClick: keepLocal }) : null)),
      formError()
    ];
    if (view.accountError) {
      out.push(h('div.callout.callout-info', icon(view.accountError.code === 'offline' ? 'moon' : 'info'), h('div', t('main.loadFailed', { reason: errorText(view.accountError) }),
        h('div.acc-actions', button('btn-sm btn-outline', t('main.retry'), { key: 'acc-reload', icon: 'refresh', onClick: () => { loadAccount(); render(); } })))));
    } else if (!a) out.push(app.components.create('skeleton', { lines: 4 }));
    else {
      const rows = a.backups.map(b => {
        const when = whenMs(b.createdAt);
        return h('li.acc-row', h('span.acc-row-ico', icon('file', 16)),
          h('div.acc-row-main', h('span.acc-row-t', when), h('span.acc-row-s', t('main.versionSub', { device: b.device, kb: fmt.number(Math.max(1, Math.round(b.bytes / 1024))) }))),
          button('btn-sm btn-outline', t('main.restore'), { key: 'acc-version-' + b.revision, aria: t('main.restoreAria', { when }), disabled: view.busy, onClick: () => restoreVersion(b, a.revision) }));
      });
      out.push(card('versions', t('main.versions'), t('main.versionsSub'), rows.length ? h('ul.acc-list', rows) : h('p.acc-faint', t('main.none'))));
      const others = a.devices.filter(x => !x.current).length;
      out.push(card('devices', t('main.devices'), null, [
        h('ul.acc-list', a.devices.map(x => h('li.acc-row', h('span.acc-row-ico', icon(x.current ? 'check-circle' : 'clock', 16)),
          h('div.acc-row-main', h('span.acc-row-t', x.device), h('span.acc-row-s', x.current ? t('main.current') : t('main.used', { when: whenMs(x.usedAt) })))))),
        others ? h('div.acc-actions', button('btn-secondary', t('main.others'), { key: 'acc-others', onClick: signOutOthers })) : null]));
    }
    out.push(card('security', t('main.security'), null, h('div.acc-actions.acc-actions-row',
      button('btn-secondary', t('main.password'), { key: 'acc-password-open', onClick: () => show('password') }),
      button('btn-secondary', t('main.newCode'), { key: 'acc-code-open', onClick: () => show('newCode') }),
      button('btn-secondary', t('main.signOut'), { key: 'acc-signout', onClick: signOut }),
      button('btn-danger', t('main.remove'), { key: 'acc-remove-open', icon: 'trash', onClick: () => show('remove') }))));
    return out;
  }
  async function restoreVersion(b, latest) {
    const v = view;
    v.busy = true; v.error = null; render();
    try {
      const got = await engine.download(b.revision);
      if (view !== v) return;
      v.busy = false;
      openPreview(got, { older: got.revision !== latest, latest });
    } catch (err) {
      if (view !== v) return;
      v.busy = false;
      if (err && err.code === 'signed_out') { show('signIn'); view.error = errorText(err); } else v.error = errorText(err);
      render();
    }
  }
  async function signOutOthers() {
    const v = view;
    const ok = await app.confirm({ title: t('main.othersTitle'), body: t('main.othersBody'), confirmLabel: t('main.others') });
    if (!ok || view !== v) return;
    try { await engine.logoutOthers(); app.toast(t('main.othersDone'), { kind: 'success' }); } catch (err) { app.toast(errorText(err), { kind: 'error' }); }
    if (view === v && v.mode === 'main') { loadAccount(); render(); }
  }
  async function signOut() {
    const v = view, st = engine.status();
    const pending = st.dirty && !st.hold;
    const ok = await app.confirm({ title: t('main.signOutTitle'), body: h('div', h('p', t('main.signOutBody')), pending ? h('p', t('main.signOutPending')) : null), confirmLabel: t('main.signOut') });
    if (!ok || view !== v) return;
    engine.signOut();
    app.toast(t('main.signedOut'), { kind: 'success' });
    show('intro', { keepEmail: false });
  }

  function passwordPage() {
    const d = view.draft;
    return form(() => {
      const bad = A.passwordProblem(d.password, engine.status().email);
      if (bad) return fail('password', t('strength.' + bad, { n: A.PASSWORD_MIN }));
      run(() => engine.changePassword({ current: d.current, password: d.password }), () => { app.toast(t('password.done'), { kind: 'success' }); show('main'); });
    }, [
      h('p.acc-lead', t('password.lead')),
      hiddenUser(),
      passwordField('current', t('field.currentPassword')),
      passwordField('password', t('field.newPassword'), { isNew: true }),
      formError(),
      submitRow(t('password.submit'), { back: 'main' })
    ]);
  }
  /** The account name for password managers on forms that only ask for a password. */
  function hiddenUser() { return h('input.sr-only', { type: 'text', name: 'username', autocomplete: 'username', value: engine.status().email || '', tabindex: '-1', 'aria-hidden': 'true', readonly: true }); }
  function newCodePage() {
    const d = view.draft;
    return form(() => run(() => engine.newRecoveryCode({ password: d.current }), code => openCode(code, 'main')), [
      h('p.acc-lead', t('newCode.lead')), hiddenUser(),
      passwordField('current', t('field.password')),
      formError(),
      submitRow(t('newCode.submit'), { back: 'main' })
    ]);
  }
  function removePage() {
    const d = view.draft, word = S().confirmWord(app.language());
    const label = t('remove.typeLabel', { word: '\u0000' }).split('\u0000');
    const ready = () => S().confirmMatches(d.word, app.language()) && !!d.current;
    const paint = () => { const b = view.root.querySelector('[data-key="acc-submit"]'); if (b) b.disabled = !ready(); };
    const el = form(() => {
      if (!ready()) return;
      run(() => engine.remove({ password: d.current }), () => { app.toast(t('remove.done'), { kind: 'success', duration: 8000 }); show('intro', { keepEmail: false }); });
    }, [
      h('div.callout.callout-danger', icon('warning'), h('div', t('remove.lead'))),
      h('p.acc-faint', t('remove.copy')),
      hiddenUser(),
      passwordField('current', t('field.password')),
      app.components.create('field', { label: [label[0], h('b.set-word', word), label[1] || ''], id: 'acc-word', control: input('word', { autocomplete: 'off', autocapitalize: 'characters' }) }),
      formError(),
      submitRow(t('remove.submit'), { danger: true, disabled: !ready(), back: 'main' })
    ]);
    el.addEventListener('input', paint);
    return el;
  }

  // ---------------------------------------------------------------- open
  function busyInput() {
    if (!view) return false;
    const d = view.draft;
    return view.mode === 'code' || view.busy || !!(d.password || d.current || d.code);
  }
  function firstMode(wanted) {
    const st = engine.status();
    if (!engine.supported) return 'intro';
    if (st.signedIn) return wanted === 'restore' && st.hold ? 'restore' : 'main';
    return wanted === 'create' || wanted === 'signIn' || wanted === 'recover' ? wanted : 'intro';
  }
  function open(params) {
    const p = params || {};
    if (view && view.handle && view.handle.isOpen()) { if (view.mode !== 'code' && !view.busy) show(firstMode(p.mode)); return view.handle; }
    const v = view = { handle: null, root: h('div.acc'), mode: 'intro', from: p.from || null, draft: {}, error: null, field: null, busy: false, reveal: {}, code: null, codeNext: null, account: null, accountError: null, backup: null, backupError: null, after: null, leaving: false, asking: false };
    v.handle = app.dialogs.create({
      title: t('title'), eyebrow: t('title'), kind: 'modal', size: 'md', className: 'acc-dlg dlg-full', body: v.root, initialFocus: '.dlg-panel', isBusy: busyInput,
      beforeClose() {
        if (v.mode !== 'code' || v.leaving) return true;
        // the code is shown once: closing needs a clear yes
        if (!v.asking) {
          v.asking = true;
          app.confirm({ title: t('code.leaveTitle'), body: t('code.leaveBody'), confirmLabel: t('code.leave'), danger: true }).then(ok => {
            v.asking = false;
            if (ok) { v.leaving = true; v.handle.close(); }
          });
        }
        return false;
      },
      onClose() {
        const after = v.after;
        offs.forEach(off => off());
        v.draft = {}; v.code = null; v.backup = null; v.root.replaceChildren();
        if (view === v) view = null;
        if (after) after();
      }
    });
    const offs = [
      on(() => { if (view === v && v.mode === 'main' && !v.busy) { if (engine.status().signedIn) render(); } }),
      app.on('language', () => { if (view === v) render(); })
    ];
    show(firstMode(p.mode));
    return v.handle;
  }
  app.dialogs.register('account', { open });

  UI.account = {
    MESSAGES, SECRET, META_KEY, BASE_KEY, TIMING, PAGES, createEngine, readMeta, fingerprint, contentOf, isEmptyState, deviceName, safeMerge, looksLikeLoss, validState,
    get supported() { return engine.supported; },
    status: () => engine.status(), chip, statusText, errorText, text: t, on, backupNow
  };
})(globalThis);
