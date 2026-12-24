import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';
import {
  connectionFormProtocol,
  type ConnectionDraft,
  type ConnectionFormProtocol,
  type ConnectionFormState,
} from '../../../../../src/shared/protocols/connection-form';
import { RpcPeer } from '../../../../../src/shared/rpc';
import App from '../../../../../webview/src/apps/connection-form/App.svelte';
import { createTranslator } from '../../../../../webview/src/lib/i18n';
import { must } from '../../../../helpers/must';
import { createLinkedTransports, flush } from '../../../../helpers/rpc';

type HostPeer = RpcPeer<ConnectionFormProtocol['host'], ConnectionFormProtocol['webview']>;

const DRIVERS: ConnectionFormState['drivers'] = [
  { id: 'mysql', defaultPort: 3306, file: false },
  { id: 'postgres', defaultPort: 5432, file: false },
  { id: 'sqlite', file: true },
];

/** The cards of the Database picker, in order. */
function choiceCards(): HTMLElement[] {
  const group = screen.getByRole('radiogroup', { name: 'Database' });
  return within(group).getAllByRole('radio');
}

/** The drivers the Database picker offers, without the compatible servers after them. */
function driverOptions(): string[] {
  return choiceCards()
    .filter((card) => !(card.getAttribute('data-value') ?? '').startsWith('preset:'))
    .map((card) => card.textContent.trim());
}

/** The compatible servers the picker offers after the drivers. */
function compatibleOptions(): string[] {
  return choiceCards()
    .filter((card) => (card.getAttribute('data-value') ?? '').startsWith('preset:'))
    .map((card) => card.textContent.trim());
}

/** Picks a driver id or `preset:<id>` in the Database picker. */
async function chooseDatabase(value: string): Promise<void> {
  const card = choiceCards().find((item) => item.getAttribute('data-value') === value);
  if (card === undefined) {
    throw new Error(`No database card ${value}`);
  }
  await fireEvent.click(card);
}

function newState(overrides: Partial<ConnectionFormState> = {}): ConnectionFormState {
  return {
    input: { name: '', driver: 'mysql', host: '127.0.0.1', port: 3306 },
    hasStoredPassword: false,
    storedSsh: [],
    drivers: DRIVERS,
    ...overrides,
  };
}

function setup(lang = 'en') {
  const transports = createLinkedTransports();
  const host: HostPeer = new RpcPeer({
    local: connectionFormProtocol.host,
    remote: connectionFormProtocol.webview,
    transport: transports.host,
  });
  const rpc = new RpcPeer({
    local: connectionFormProtocol.webview,
    remote: connectionFormProtocol.host,
    transport: transports.webview,
  });
  const ready = vi.fn();
  const closed = vi.fn();
  host.on('ready', ready);
  host.on('close', closed);
  const view = render(App, { props: { rpc, t: createTranslator(lang) } });
  return { host, rpc, ready, closed, view };
}

function field(name: string): HTMLInputElement {
  return screen.getByLabelText<HTMLInputElement>(name, { selector: 'input' });
}

function notice(): string | null {
  return screen.queryByTestId('notice')?.textContent.trim() ?? null;
}

async function withState(state: ConnectionFormState = newState()) {
  const harness = setup();
  await flush();
  harness.host.emit('state', state);
  await waitFor(() => {
    expect(screen.queryByRole('heading', { level: 1 })).not.toBeNull();
  });
  return harness;
}

describe('connection form App', () => {
  it('tells the host it is ready and waits for state', async () => {
    const { ready } = setup();
    await flush();
    expect(ready).toHaveBeenCalledOnce();
    expect(screen.getByText('Loading…')).toBeTruthy();
  });

  it('shows the new-connection title and the driver defaults', async () => {
    await withState();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('New connection');
    expect(field('Host').value).toBe('127.0.0.1');
    expect(field('Port').value).toBe('3306');
  });

  it('shows the edit title for a saved connection', async () => {
    await withState(
      newState({ connectionId: 'c1', input: { name: 'Local', driver: 'mysql', host: 'db' } }),
    );
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Edit connection');
    expect(field('Name').value).toBe('Local');
  });

  it('never renders a stored password, only a hint', async () => {
    await withState(
      newState({
        connectionId: 'c1',
        input: { name: 'L', driver: 'mysql', host: 'h' },
        hasStoredPassword: true,
        storedSsh: [],
      }),
    );
    expect(field('Password').value).toBe('');
    expect(
      screen.getAllByText('A password is saved; leave empty to keep it').length,
    ).toBeGreaterThan(0);
  });

  it('swaps the fields when a file driver is chosen', async () => {
    await withState();
    await chooseDatabase('sqlite');
    await waitFor(() => {
      expect(screen.queryByLabelText('Database file')).not.toBeNull();
    });
    expect(screen.queryByLabelText('Host')).toBeNull();
    expect(screen.queryByLabelText('Port')).toBeNull();
  });

  it('marks the fields that must be filled with a red star and aria-required', async () => {
    await withState();
    expect(field('Host').getAttribute('aria-required')).toBe('true');
    expect(field('Name').getAttribute('aria-required')).toBe('true');
    expect(field('Port').hasAttribute('aria-required')).toBe(false);
    expect(field('Password').hasAttribute('aria-required')).toBe(false);
    await chooseDatabase('sqlite');
    await waitFor(() => {
      expect(field('Database file').getAttribute('aria-required')).toBe('true');
    });
  });

  it('draws the mark of the chosen database in the header and on the cards', async () => {
    await withState();
    const container = document.body;
    expect(container.querySelector('.header-icon [data-driver="mysql"]')).not.toBeNull();
    await chooseDatabase('sqlite');
    await waitFor(() => {
      expect(container.querySelector('.header-icon [data-driver="sqlite"]')).not.toBeNull();
    });
    expect(container.querySelectorAll('.card-choice [data-driver]').length).toBe(3);
  });

  it('offers the default port of the newly chosen driver', async () => {
    await withState();
    await chooseDatabase('postgres');
    await waitFor(() => {
      expect(field('Port').value).toBe('5432');
    });
  });

  describe('saving', () => {
    it('sends the trimmed draft and reports success', async () => {
      const { host } = await withState();
      const save = vi.fn(() => ({ connectionId: 'c1' }));
      host.handle('save', save);
      await fireEvent.input(field('Name'), { target: { value: '  Local  ' } });
      await fireEvent.input(field('User'), { target: { value: 'root' } });
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(notice()).toBe('Connection saved');
      });
      expect(save).toHaveBeenCalledWith({
        input: { name: 'Local', driver: 'mysql', host: '127.0.0.1', port: 3306, user: 'root' },
        password: { kind: 'keep' },
      });
    });

    it('sends a typed password as a replacement', async () => {
      const { host } = await withState();
      const drafts: ConnectionDraft[] = [];
      host.handle('save', (draft) => {
        drafts.push(draft);
        return { connectionId: 'c1' };
      });
      await fireEvent.input(field('Name'), { target: { value: 'Local' } });
      await fireEvent.input(field('Password'), { target: { value: 'hunter2' } });
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(drafts).toHaveLength(1);
      });
      expect(drafts[0]?.password).toEqual({ kind: 'set', value: 'hunter2' });
    });

    it('blocks saving while fields are missing and marks them', async () => {
      const { host } = await withState();
      const save = vi.fn(() => ({ connectionId: 'c1' }));
      host.handle('save', save);
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(notice()).toBe('Fill in the highlighted fields');
      });
      expect(save).not.toHaveBeenCalled();
      expect(screen.getByText('Give the connection a name')).toBeTruthy();
      expect(field('Name').getAttribute('aria-invalid')).toBe('true');
    });

    it('does not mark fields before the first attempt', async () => {
      await withState();
      expect(screen.queryByText('Give the connection a name')).toBeNull();
      expect(field('Name').getAttribute('aria-invalid')).toBe('false');
    });

    it('reports a bad port without contacting the host', async () => {
      const { host } = await withState();
      const save = vi.fn(() => ({ connectionId: 'c1' }));
      host.handle('save', save);
      await fireEvent.input(field('Name'), { target: { value: 'Local' } });
      await fireEvent.input(field('Port'), { target: { value: '99999' } });
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(screen.getByText('Port must be a number from 1 to 65535')).toBeTruthy();
      });
      expect(save).not.toHaveBeenCalled();
    });

    it('shows the error the host reports', async () => {
      const { host } = await withState();
      host.handle('save', () => {
        throw new Error('The name is already taken');
      });
      await fireEvent.input(field('Name'), { target: { value: 'Local' } });
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(notice()).toBe('The name is already taken');
      });
    });

    it('disables the buttons while saving', async () => {
      const { host } = await withState();
      let finish: (() => void) | undefined;
      host.handle(
        'save',
        () =>
          new Promise((resolve) => {
            finish = () => {
              resolve({ connectionId: 'c1' });
            };
          }),
      );
      await fireEvent.input(field('Name'), { target: { value: 'Local' } });
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'Saving…' })).toBeTruthy();
      });
      expect(
        screen.getByRole<HTMLButtonElement>('button', { name: 'Test connection' }).disabled,
      ).toBe(true);
      finish?.();
      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy();
      });
    });
  });

  describe('testing', () => {
    it('reports a working connection', async () => {
      const { host } = await withState();
      host.handle('test', () => ({}));
      await fireEvent.input(field('Name'), { target: { value: 'Local' } });
      await fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));
      await waitFor(() => {
        expect(notice()).toBe('Connection works');
      });
    });

    it('shows the failure from the host', async () => {
      const { host } = await withState();
      host.handle('test', () => {
        throw new Error('Access denied for user');
      });
      await fireEvent.input(field('Name'), { target: { value: 'Local' } });
      await fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));
      await waitFor(() => {
        expect(notice()).toBe('Access denied for user');
      });
    });
  });

  describe('file driver', () => {
    it('fills the path from the file dialog', async () => {
      const { host } = await withState(newState({ input: { name: 'db', driver: 'sqlite' } }));
      host.handle('pickFile', ({ create }) => ({ file: create ? '/new.db' : '/chosen.db' }));
      await fireEvent.click(screen.getByRole('button', { name: 'Browse…' }));
      await waitFor(() => {
        expect(field('Database file').value).toBe('/chosen.db');
      });
      await fireEvent.click(screen.getByRole('button', { name: 'New file…' }));
      await waitFor(() => {
        expect(field('Database file').value).toBe('/new.db');
      });
    });

    it('keeps the current path when the dialog is dismissed', async () => {
      const { host } = await withState(
        newState({ input: { name: 'db', driver: 'sqlite', file: '/keep.db' } }),
      );
      host.handle('pickFile', () => ({}));
      await fireEvent.click(screen.getByRole('button', { name: 'Browse…' }));
      await flush();
      expect(field('Database file').value).toBe('/keep.db');
    });
  });

  describe('SQLite file on a server (V12.8)', () => {
    const remote = {
      name: 'db',
      driver: 'sqlite',
      file: '/srv/app/data.db',
      ssh: { id: 'main', host: 'bastion', user: 'deploy', auth: 'password' },
    } as const;

    it('offers SSH for a SQLite file, and no proxy or TLS', async () => {
      await withState(newState({ input: { name: 'db', driver: 'sqlite', file: '/a.db' } }));
      expect(screen.getByText('The file is on a server: open it through SSH')).toBeTruthy();
      expect(screen.queryByTestId('use-proxy')).toBeNull();
      expect(screen.queryByText('Connect through an SSH tunnel')).toBeNull();
    });

    it('asks for the path on the server and hides the file dialog when SSH is on', async () => {
      await withState(newState({ input: remote }));
      expect(field('Path of the file on the server').value).toBe('/srv/app/data.db');
      expect(screen.queryByRole('button', { name: 'Browse…' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'New file…' })).toBeNull();
      expect(
        screen.getByText('Copied over SFTP when you connect and opened read-only'),
      ).toBeTruthy();
    });

    it('is a plain local file while SSH is off', async () => {
      await withState(newState({ input: { name: 'db', driver: 'sqlite', file: '/a.db' } }));
      expect(field('Database file').value).toBe('/a.db');
      expect(screen.getByRole('button', { name: 'Browse…' })).toBeTruthy();
    });

    describe('changes on the server (V13.33)', () => {
      const LABEL = 'Allow changes: run them on the server';

      it('offers the switch only for a file behind SSH', async () => {
        await withState(newState({ input: { name: 'db', driver: 'sqlite', file: '/a.db' } }));
        expect(screen.queryByLabelText(LABEL)).toBeNull();
      });

      it('is off by default and says what it does', async () => {
        await withState(newState({ input: remote }));
        const box = screen.getByLabelText<HTMLInputElement>(LABEL);
        expect(box.checked).toBe(false);
        expect(screen.getByText(/run on the server through Python 3/)).toBeTruthy();
      });

      it('sends the switch when it is on', async () => {
        const { host } = await withState(newState({ input: { ...remote, remoteWrite: true } }));
        expect(screen.getByLabelText<HTMLInputElement>(LABEL).checked).toBe(true);
        const saved = vi.fn((_draft: unknown) => ({ connectionId: 'c1' }));
        host.handle('save', saved);
        await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
        await waitFor(() => {
          expect(saved).toHaveBeenCalledTimes(1);
        });
        expect(saved.mock.calls[0]?.[0]).toMatchObject({ input: { remoteWrite: true } });
      });

      it('sends it after the box is ticked', async () => {
        const { host } = await withState(newState({ input: remote }));
        await fireEvent.click(screen.getByLabelText(LABEL));
        const saved = vi.fn((_draft: unknown) => ({ connectionId: 'c1' }));
        host.handle('save', saved);
        await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
        await waitFor(() => {
          expect(saved).toHaveBeenCalledTimes(1);
        });
        expect(saved.mock.calls[0]?.[0]).toMatchObject({ input: { remoteWrite: true } });
      });

      it('is switched off and blocked while the connection is read-only', async () => {
        await withState(newState({ input: { ...remote, readOnly: true, remoteWrite: true } }));
        expect(screen.getByLabelText<HTMLInputElement>(LABEL).disabled).toBe(true);
      });

      it('speaks Russian', async () => {
        const harness = setup('ru');
        await flush();
        harness.host.emit('state', newState({ input: remote }));
        await waitFor(() => {
          expect(
            screen.getByLabelText('Разрешить изменения: выполнять их на сервере'),
          ).toBeTruthy();
        });
      });
    });

    it('sends the SSH server with the path when saved', async () => {
      const { host } = await withState(newState({ input: remote }));
      const saved = vi.fn((_draft: unknown) => ({ connectionId: 'c1' }));
      host.handle('save', saved);
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(saved).toHaveBeenCalledTimes(1);
      });
      expect(saved.mock.calls[0]?.[0]).toMatchObject({
        input: { driver: 'sqlite', file: '/srv/app/data.db', ssh: { host: 'bastion' } },
      });
    });
  });

  it('asks the host to close on Cancel', async () => {
    const { closed } = await withState();
    await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => {
      expect(closed).toHaveBeenCalledOnce();
    });
  });

  it('replaces what is on screen when the host sends new state', async () => {
    const { host } = await withState();
    await fireEvent.input(field('Name'), { target: { value: 'typed over' } });
    host.emit(
      'state',
      newState({ connectionId: 'c1', input: { name: 'From host', driver: 'mysql', host: 'h' } }),
    );
    await waitFor(() => {
      expect(field('Name').value).toBe('From host');
    });
  });

  it('tells which URLs the URL field takes without listing only the first few', async () => {
    await withState();
    const hint = screen.getByText(/Paste a connection URL/u).textContent;
    for (const scheme of ['mysql://', 'postgres://', 'mongodb://', 'redis://', 'kafka://']) {
      expect(hint).toContain(scheme);
    }
  });

  it('tells it in Russian too', async () => {
    const harness = setup('ru');
    await flush();
    harness.host.emit('state', newState());
    await waitFor(() => {
      expect(screen.getByText(/Вставьте URL подключения/u).textContent).toContain('redis://');
    });
  });

  it('uses the page language', async () => {
    const harness = setup('ru');
    await flush();
    harness.host.emit('state', newState());
    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Новое подключение');
    });
    expect(screen.getByRole('button', { name: 'Сохранить' })).toBeTruthy();
  });

  describe('proxy port', () => {
    async function enableProxy(): Promise<void> {
      await fireEvent.click(screen.getByTestId('use-proxy'));
      await waitFor(() => {
        expect(screen.queryByLabelText('Proxy host')).not.toBeNull();
      });
    }

    it('starts with the port of the default kind and follows the kind until it is typed over', async () => {
      await withState();
      await enableProxy();
      expect(field('Proxy port').value).toBe('1080');
      const kind = screen.getByLabelText<HTMLSelectElement>('Proxy type');
      await fireEvent.change(kind, { target: { value: 'http' } });
      expect(field('Proxy port').value).toBe('8080');
      await fireEvent.input(field('Proxy port'), { target: { value: '3128' } });
      await fireEvent.change(kind, { target: { value: 'socks5' } });
      expect(field('Proxy port').value).toBe('3128');
    });
  });

  describe('saved servers', () => {
    const SERVER = {
      id: 's1',
      name: 'Prod box',
      ssh: {
        id: 'srv-hop',
        host: 'prod.example.com',
        port: 2200,
        user: 'deploy',
        auth: 'password' as const,
        jumps: [{ id: 'srv-jump', host: 'gate', user: 'jump', auth: 'agent' as const }],
      },
      proxy: { kind: 'http' as const, host: 'px', user: 'pxu' },
    };
    const CHOICE = {
      server: SERVER,
      storedSsh: [
        { hopId: 'srv-hop', password: true, passphrase: false },
        { hopId: 'srv-jump', password: false, passphrase: false },
      ],
      proxyPassword: true,
    };

    async function openTunnel(state: ConnectionFormState) {
      const harness = await withState(state);
      await fireEvent.click(
        screen.getByRole('checkbox', { name: 'Connect through an SSH tunnel' }),
      );
      await waitFor(() => {
        expect(screen.queryByLabelText('SSH host')).not.toBeNull();
      });
      return harness;
    }

    it('offers no choice when no server is saved', async () => {
      await openTunnel(newState());
      expect(screen.queryByTestId('ssh-server-pick')).toBeNull();
    });

    it('fills the tunnel and the proxy from the chosen server, keeping manual input possible', async () => {
      await openTunnel(newState({ servers: [CHOICE] }));
      const pick = screen.getByTestId<HTMLSelectElement>('ssh-server-pick');
      expect([...pick.options].map((option) => option.textContent.trim())).toEqual([
        'Enter manually',
        'Prod box — deploy@prod.example.com:2200',
      ]);
      await fireEvent.change(pick, { target: { value: 's1' } });
      await waitFor(() => {
        expect(field('SSH host').value).toBe('prod.example.com');
      });
      expect(field('SSH port').value).toBe('2200');
      expect(field('SSH user').value).toBe('deploy');
      expect(
        screen.getAllByText('A password is saved; leave empty to keep it').length,
      ).toBeGreaterThan(0);
      expect(field('Proxy host').value).toBe('px');
      expect(field('Proxy port').value).toBe('8080');
      expect(field('Jump 1: SSH host').value).toBe('gate');
      await fireEvent.input(field('SSH host'), { target: { value: 'other.example.com' } });
      expect(field('SSH host').value).toBe('other.example.com');
    });

    it('links the filled hops and the proxy to the server when saved, without any secret', async () => {
      const { host } = await openTunnel(newState({ servers: [CHOICE] }));
      const drafts: ConnectionDraft[] = [];
      host.handle('save', (draft) => {
        drafts.push(draft);
        return { connectionId: 'c1' };
      });
      await fireEvent.input(field('Name'), { target: { value: 'Prod' } });
      await fireEvent.change(screen.getByTestId('ssh-server-pick'), { target: { value: 's1' } });
      await waitFor(() => {
        expect(field('SSH host').value).toBe('prod.example.com');
      });
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(drafts).toHaveLength(1);
      });
      const [draft] = drafts;
      expect(draft?.ssh?.map((change) => change.fromServer)).toEqual([
        { serverId: 's1', hopId: 'srv-jump' },
        { serverId: 's1', hopId: 'srv-hop' },
      ]);
      expect(
        draft?.ssh?.every(
          (change) => change.password.kind === 'keep' || change.password.kind === 'clear',
        ),
      ).toBe(true);
      expect(draft?.proxyFromServer).toBe('s1');
      expect(draft?.proxyPassword).toEqual({ kind: 'keep' });
      expect(JSON.stringify(draft)).not.toContain('"value"');
    });

    it('fills only the login of a jump host from a server, not its jumps', async () => {
      await openTunnel(newState({ servers: [CHOICE] }));
      await fireEvent.click(screen.getByRole('button', { name: 'Add jump host' }));
      const picks = screen.getAllByTestId<HTMLSelectElement>('ssh-server-pick');
      expect(picks).toHaveLength(2);
      await fireEvent.change(must(picks[1]), { target: { value: 's1' } });
      await waitFor(() => {
        expect(field('Jump 1: SSH host').value).toBe('prod.example.com');
      });
      // The only saved server is now the jump's, so the SSH server itself has nothing left to pick.
      expect(screen.getByTestId<HTMLSelectElement>('ssh-server-pick').value).toBe('s1');
      expect(screen.queryByLabelText('Jump 2: SSH host')).toBeNull();
    });
  });

  describe('SSH tunnel', () => {
    function checkbox(name: string): HTMLInputElement {
      return screen.getByRole<HTMLInputElement>('checkbox', { name });
    }

    async function enableSsh(): Promise<void> {
      await fireEvent.click(checkbox('Connect through an SSH tunnel'));
      await waitFor(() => {
        expect(screen.queryByLabelText('SSH host')).not.toBeNull();
      });
    }

    it('hides the SSH fields until the tunnel is turned on', async () => {
      await withState();
      expect(screen.queryByLabelText('SSH host')).toBeNull();
      await enableSsh();
      expect(field('SSH port').value).toBe('22');
      expect(screen.getByText('Default: 22')).toBeTruthy();
    });

    it('offers no tunnel for file databases', async () => {
      await withState();
      await chooseDatabase('sqlite');
      await waitFor(() => {
        expect(screen.queryByLabelText('Database file')).not.toBeNull();
      });
      expect(screen.queryByRole('checkbox', { name: 'Connect through an SSH tunnel' })).toBeNull();
    });

    it('sends the hop and its typed password', async () => {
      const { host } = await withState();
      const drafts: ConnectionDraft[] = [];
      host.handle('save', (draft) => {
        drafts.push(draft);
        return { connectionId: 'c1' };
      });
      await fireEvent.input(field('Name'), { target: { value: 'Prod' } });
      await enableSsh();
      await fireEvent.input(field('SSH host'), { target: { value: ' bastion ' } });
      await fireEvent.input(field('SSH port'), { target: { value: '2222' } });
      await fireEvent.input(field('SSH user'), { target: { value: 'deploy' } });
      await fireEvent.input(field('SSH password'), { target: { value: 'sshpw' } });
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(drafts).toHaveLength(1);
      });
      const [draft] = drafts;
      expect(draft?.input.ssh).toMatchObject({
        host: 'bastion',
        port: 2222,
        user: 'deploy',
        auth: 'password',
      });
      expect(draft?.ssh).toEqual([
        {
          hopId: draft?.input.ssh?.id,
          password: { kind: 'set', value: 'sshpw' },
          passphrase: { kind: 'clear' },
        },
      ]);
    });

    it('marks missing SSH fields and does not save', async () => {
      const { host } = await withState();
      const save = vi.fn(() => ({ connectionId: 'c1' }));
      host.handle('save', save);
      await fireEvent.input(field('Name'), { target: { value: 'Prod' } });
      await enableSsh();
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(screen.getByText('Enter the SSH user')).toBeTruthy();
      });
      expect(field('SSH host').getAttribute('aria-invalid')).toBe('true');
      expect(save).not.toHaveBeenCalled();
    });

    it('asks for a key file and passphrase when signing in with a key', async () => {
      const { host } = await withState();
      host.handle('pickKeyFile', () => ({ file: '/home/me/.ssh/id_ed25519' }));
      const drafts: ConnectionDraft[] = [];
      host.handle('save', (draft) => {
        drafts.push(draft);
        return { connectionId: 'c1' };
      });
      await fireEvent.input(field('Name'), { target: { value: 'Prod' } });
      await enableSsh();
      await fireEvent.input(field('SSH host'), { target: { value: 'bastion' } });
      await fireEvent.input(field('SSH user'), { target: { value: 'deploy' } });
      await fireEvent.change(screen.getByLabelText('Sign in with'), { target: { value: 'key' } });
      await waitFor(() => {
        expect(screen.queryByLabelText('Private key file')).not.toBeNull();
      });
      expect(screen.queryByLabelText('SSH password')).toBeNull();
      const [browse] = screen.getAllByRole('button', { name: 'Browse…' });
      if (browse === undefined) {
        throw new Error('expected a Browse button');
      }
      await fireEvent.click(browse);
      await waitFor(() => {
        expect(field('Private key file').value).toBe('/home/me/.ssh/id_ed25519');
      });
      await fireEvent.input(field('Key passphrase'), { target: { value: 'pp' } });
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(drafts).toHaveLength(1);
      });
      expect(drafts[0]?.input.ssh).toMatchObject({
        auth: 'key',
        keyFile: '/home/me/.ssh/id_ed25519',
      });
      expect(drafts[0]?.ssh?.[0]).toMatchObject({
        password: { kind: 'clear' },
        passphrase: { kind: 'set', value: 'pp' },
      });
    });

    it('offers an agent socket, empty meaning the usual one', async () => {
      await withState();
      await enableSsh();
      await fireEvent.change(screen.getByLabelText('Sign in with'), { target: { value: 'agent' } });
      await waitFor(() => {
        expect(field('Agent socket').value).toBe('');
      });
      expect(screen.queryByLabelText('Key passphrase')).toBeNull();
    });

    it('shows a saved SSH password as a hint and keeps it when untouched', async () => {
      const { host } = await withState(
        newState({
          connectionId: 'c1',
          input: {
            name: 'Prod',
            driver: 'mysql',
            host: 'db',
            ssh: { id: 'main', host: 'bastion', user: 'deploy', auth: 'password' },
          },
          storedSsh: [{ hopId: 'main', password: true, passphrase: false }],
        }),
      );
      expect(checkbox('Connect through an SSH tunnel').checked).toBe(true);
      expect(field('SSH password').value).toBe('');
      expect(screen.getAllByText('A password is saved; leave empty to keep it')).toHaveLength(1);
      const drafts: ConnectionDraft[] = [];
      host.handle('save', (draft) => {
        drafts.push(draft);
        return { connectionId: 'c1' };
      });
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(drafts).toHaveLength(1);
      });
      expect(drafts[0]?.ssh).toEqual([
        { hopId: 'main', password: { kind: 'keep' }, passphrase: { kind: 'clear' } },
      ]);
    });

    it('has a folded SSH algorithms section (V13.10)', async () => {
      await withState();
      await enableSsh();
      const section = screen.getByText('SSH algorithms').closest('details');
      expect(section?.open).toBe(false);
    });

    it('opens the section by itself once a rule is saved (V13.10)', async () => {
      await withState(
        newState({
          connectionId: 'c1',
          input: {
            name: 'Old',
            driver: 'mysql',
            host: 'db',
            ssh: {
              id: 'main',
              host: 'old',
              user: 'u',
              auth: 'agent',
              algorithms: { kex: '+diffie-hellman-group1-sha1' },
            },
          },
        }),
      );
      expect(screen.getByText('SSH algorithms').closest('details')?.open).toBe(true);
      expect(field('Key exchange').value).toBe('+diffie-hellman-group1-sha1');
    });

    it('says out loud that a rule allows weak methods, and names an unknown one (V13.10)', async () => {
      await withState();
      await enableSsh();
      expect(screen.queryByText(/Allows weak, outdated methods/u)).toBeNull();
      await fireEvent.input(field('Key exchange'), {
        target: { value: '+diffie-hellman-group1-sha1' },
      });
      await waitFor(() => {
        expect(
          screen.getByText(/Allows weak, outdated methods: diffie-hellman-group1-sha1/u),
        ).toBeTruthy();
      });
      await fireEvent.input(field('Cipher'), { target: { value: '+nonsense' } });
      await waitFor(() => {
        expect(screen.getByText('Not supported: nonsense')).toBeTruthy();
      });
    });

    it('offers the supported names of each kind in a list (V13.10)', async () => {
      await withState();
      await enableSsh();
      const list = field('Cipher').getAttribute('list');
      expect(list).not.toBeNull();
      const options = [...document.querySelectorAll(`datalist[id="${list ?? ''}"] option`)];
      expect(options.map((option) => option.getAttribute('value'))).toContain('aes128-cbc');
    });

    it('sends the rules with the hop and blocks a save while one is wrong (V13.10)', async () => {
      const { host } = await withState();
      await enableSsh();
      await fireEvent.input(field('SSH host'), { target: { value: 'old' } });
      await fireEvent.input(field('SSH user'), { target: { value: 'u' } });
      await fireEvent.input(field('Name'), { target: { value: 'Old' } });
      await fireEvent.input(field('Host'), { target: { value: 'db' } });
      const drafts: ConnectionDraft[] = [];
      host.handle('save', (draft) => {
        drafts.push(draft);
        return { connectionId: 'c1' };
      });
      await fireEvent.input(field('Cipher'), { target: { value: '+nonsense' } });
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      expect(drafts).toHaveLength(0);
      await fireEvent.input(field('Cipher'), { target: { value: '+aes128-cbc' } });
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(drafts).toHaveLength(1);
      });
      expect(drafts[0]?.input.ssh?.algorithms).toEqual({ cipher: '+aes128-cbc' });
    });

    it('sends no hop once the tunnel is turned off again', async () => {
      const { host } = await withState(
        newState({
          connectionId: 'c1',
          input: {
            name: 'Prod',
            driver: 'mysql',
            host: 'db',
            ssh: { id: 'main', host: 'bastion', user: 'deploy', auth: 'agent' },
          },
        }),
      );
      const drafts: ConnectionDraft[] = [];
      host.handle('save', (draft) => {
        drafts.push(draft);
        return { connectionId: 'c1' };
      });
      await fireEvent.click(checkbox('Connect through an SSH tunnel'));
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(drafts).toHaveLength(1);
      });
      expect(drafts[0]?.input.ssh).toBeUndefined();
      expect(drafts[0]?.ssh).toBeUndefined();
    });

    it('adds, orders and removes jump hosts, and sends them in order', async () => {
      const { host } = await withState();
      const drafts: ConnectionDraft[] = [];
      host.handle('save', (draft) => {
        drafts.push(draft);
        return { connectionId: 'c1' };
      });
      await fireEvent.input(field('Name'), { target: { value: 'Deep' } });
      await enableSsh();
      await fireEvent.input(field('SSH host'), { target: { value: 'inner' } });
      await fireEvent.input(field('SSH user'), { target: { value: 'deploy' } });
      const add = screen.getByRole('button', { name: 'Add jump host' });
      await fireEvent.click(add);
      await fireEvent.click(add);
      await fireEvent.click(add);
      await waitFor(() => {
        expect(screen.queryByLabelText('Jump 3: SSH host')).not.toBeNull();
      });
      for (const n of [1, 2, 3]) {
        await fireEvent.input(field(`Jump ${n}: SSH host`), { target: { value: `j${n}` } });
        await fireEvent.input(field(`Jump ${n}: SSH user`), { target: { value: 'u' } });
      }
      expect(
        screen.getByRole<HTMLButtonElement>('button', { name: 'Jump 1: Move up' }).disabled,
      ).toBe(true);
      await fireEvent.click(screen.getByRole('button', { name: 'Jump 1: Move down' }));
      await fireEvent.click(screen.getByRole('button', { name: 'Jump 3: Remove' }));
      await waitFor(() => {
        expect(screen.queryByLabelText('Jump 3: SSH host')).toBeNull();
      });
      expect(field('Jump 1: SSH host').value).toBe('j2');
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(drafts).toHaveLength(1);
      });
      const ssh = drafts[0]?.input.ssh;
      expect(ssh?.host).toBe('inner');
      expect(ssh?.jumps?.map((hop) => hop.host)).toEqual(['j2', 'j1']);
      expect(drafts[0]?.ssh?.map((change) => change.hopId)).toEqual([
        ...(ssh?.jumps ?? []).map((hop) => hop.id),
        ssh?.id,
      ]);
    });

    it('stops offering jump hosts at the limit', async () => {
      await withState();
      await enableSsh();
      for (let i = 0; i < 5; i++) {
        await fireEvent.click(screen.getByRole('button', { name: 'Add jump host' }));
      }
      await waitFor(() => {
        expect(screen.queryByRole('button', { name: 'Add jump host' })).toBeNull();
      });
    });

    it('marks a missing field of a jump host', async () => {
      const { host } = await withState();
      const save = vi.fn(() => ({ connectionId: 'c1' }));
      host.handle('save', save);
      await fireEvent.input(field('Name'), { target: { value: 'Deep' } });
      await enableSsh();
      await fireEvent.input(field('SSH host'), { target: { value: 'inner' } });
      await fireEvent.input(field('SSH user'), { target: { value: 'deploy' } });
      await fireEvent.click(screen.getByRole('button', { name: 'Add jump host' }));
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(field('Jump 1: SSH host').getAttribute('aria-invalid')).toBe('true');
      });
      expect(field('SSH host').getAttribute('aria-invalid')).toBe('false');
      expect(save).not.toHaveBeenCalled();
    });
  });

  describe('SSL / TLS', () => {
    it('shows the certificate files only once TLS is on', async () => {
      await withState();
      expect(screen.queryByLabelText('CA certificate')).toBeNull();
      await fireEvent.change(screen.getByLabelText('SSL / TLS'), {
        target: { value: 'verify-full' },
      });
      await waitFor(() => {
        expect(screen.queryByLabelText('CA certificate')).not.toBeNull();
      });
      expect(screen.getByText('Empty: the system’s trusted CAs')).toBeTruthy();
    });

    it('fills a file from the dialog and sends the settings', async () => {
      const { host } = await withState();
      host.handle('pickTlsFile', () => ({ file: '/certs/ca.pem' }));
      const drafts: ConnectionDraft[] = [];
      host.handle('save', (draft) => {
        drafts.push(draft);
        return { connectionId: 'c1' };
      });
      await fireEvent.input(field('Name'), { target: { value: 'Secure' } });
      await fireEvent.change(screen.getByLabelText('SSL / TLS'), {
        target: { value: 'verify-ca' },
      });
      await waitFor(() => {
        expect(screen.queryByLabelText('CA certificate')).not.toBeNull();
      });
      await fireEvent.click(screen.getByRole('button', { name: 'CA certificate: Browse…' }));
      await waitFor(() => {
        expect(field('CA certificate').value).toBe('/certs/ca.pem');
      });
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(drafts).toHaveLength(1);
      });
      expect(drafts[0]?.input.ssl).toEqual({ mode: 'verify-ca', ca: '/certs/ca.pem' });
    });

    it('marks the missing half of a client certificate', async () => {
      const { host } = await withState();
      const save = vi.fn(() => ({ connectionId: 'c1' }));
      host.handle('save', save);
      await fireEvent.input(field('Name'), { target: { value: 'Secure' } });
      await fireEvent.change(screen.getByLabelText('SSL / TLS'), { target: { value: 'require' } });
      await waitFor(() => {
        expect(screen.queryByLabelText('Client certificate')).not.toBeNull();
      });
      await fireEvent.input(field('Client certificate'), { target: { value: '/c.crt' } });
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(screen.getByText('Choose the key of the client certificate')).toBeTruthy();
      });
      expect(field('Client key').getAttribute('aria-invalid')).toBe('true');
      expect(save).not.toHaveBeenCalled();
    });

    it('shows saved TLS settings', async () => {
      await withState(
        newState({
          connectionId: 'c1',
          input: { name: 'S', driver: 'postgres', host: 'db', ssl: { mode: 'require', ca: '/ca' } },
        }),
      );
      expect(screen.getByLabelText<HTMLSelectElement>('SSL / TLS').value).toBe('require');
      expect(field('CA certificate').value).toBe('/ca');
    });
  });

  describe('connection URL', () => {
    it('fills the form from a pasted URL', async () => {
      const { host } = await withState();
      const drafts: ConnectionDraft[] = [];
      host.handle('save', (draft) => {
        drafts.push(draft);
        return { connectionId: 'c1' };
      });
      await fireEvent.input(field('Connection URL'), {
        target: { value: 'postgres://app:pw@db.example:6543/shop?sslmode=require' },
      });
      await fireEvent.click(screen.getByRole('button', { name: 'Fill' }));
      await waitFor(() => {
        expect(field('Host').value).toBe('db.example');
      });
      expect(field('Port').value).toBe('6543');
      expect(field('Name').value).toBe('shop');
      expect(field('Password').value).toBe('pw');
      expect(field('Connection URL').value).toBe('');
      expect(notice()).toBe('Filled from the URL; check the fields and save');
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(drafts).toHaveLength(1);
      });
      expect(drafts[0]).toEqual({
        input: {
          name: 'shop',
          driver: 'postgres',
          host: 'db.example',
          port: 6543,
          user: 'app',
          database: 'shop',
          ssl: { mode: 'require' },
        },
        password: { kind: 'set', value: 'pw' },
      });
    });

    it('fills on Enter and explains a URL it cannot read', async () => {
      await withState();
      await fireEvent.input(field('Connection URL'), { target: { value: 'memcached://cache' } });
      await fireEvent.keyDown(field('Connection URL'), { key: 'Enter' });
      await waitFor(() => {
        expect(
          screen.getByText('Only mysql://, mariadb://, postgres:// and sqlite:// are supported'),
        ).toBeTruthy();
      });
      expect(field('Connection URL').getAttribute('aria-invalid')).toBe('true');
      expect(field('Host').value).toBe('127.0.0.1');
    });

    it('says when the password came from an imported URL', async () => {
      const { host } = await withState(
        newState({
          input: { name: 'shop', driver: 'postgres', host: 'db' },
          importedPassword: true,
        }),
      );
      expect(
        screen.getByText('The password from the URL will be saved; type another to replace it'),
      ).toBeTruthy();
      const drafts: ConnectionDraft[] = [];
      host.handle('save', (draft) => {
        drafts.push(draft);
        return { connectionId: 'c1' };
      });
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(drafts).toHaveLength(1);
      });
      expect(drafts[0]?.password).toEqual({ kind: 'keep' });
    });
  });

  describe('folder and color', () => {
    it('offers the existing folders and sends the chosen folder and color', async () => {
      const { host } = await withState(newState({ folders: ['Prod', 'Dev'] }));
      const options = [...document.querySelectorAll('#datanest-folders option')].map(
        (option) => (option as HTMLOptionElement).value,
      );
      expect(options).toEqual(['Prod', 'Dev']);
      const drafts: ConnectionDraft[] = [];
      host.handle('save', (draft) => {
        drafts.push(draft);
        return { connectionId: 'c1' };
      });
      await fireEvent.input(field('Name'), { target: { value: 'Live' } });
      await fireEvent.input(field('Folder'), { target: { value: 'Prod' } });
      await fireEvent.change(screen.getByLabelText('Color'), { target: { value: 'red' } });
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(drafts).toHaveLength(1);
      });
      expect(drafts[0]?.input).toMatchObject({ folder: 'Prod', color: 'red' });
    });

    it('shows the saved folder and color', async () => {
      await withState(
        newState({
          connectionId: 'c1',
          input: { name: 'L', driver: 'mysql', host: 'h', folder: 'Prod', color: 'green' },
        }),
      );
      expect(field('Folder').value).toBe('Prod');
      expect(screen.getByLabelText<HTMLSelectElement>('Color').value).toBe('green');
    });
  });

  describe('production and read-only', () => {
    it('sends the flags and explains them', async () => {
      const { host } = await withState();
      const drafts: ConnectionDraft[] = [];
      host.handle('save', (draft) => {
        drafts.push(draft);
        return { connectionId: 'c1' };
      });
      await fireEvent.input(field('Name'), { target: { value: 'Live' } });
      const production = screen.getByRole<HTMLInputElement>('checkbox', {
        name: 'Production database',
      });
      expect(production.getAttribute('aria-describedby')).toBe('production-hint');
      await fireEvent.click(production);
      await fireEvent.click(screen.getByRole('checkbox', { name: 'Read-only' }));
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(drafts).toHaveLength(1);
      });
      expect(drafts[0]?.input).toMatchObject({ production: true, readOnly: true });
    });

    it('shows the saved flags', async () => {
      await withState(
        newState({
          connectionId: 'c1',
          input: { name: 'L', driver: 'mysql', host: 'h', production: true },
        }),
      );
      expect(
        screen.getByRole<HTMLInputElement>('checkbox', { name: 'Production database' }).checked,
      ).toBe(true);
      expect(screen.getByRole<HTMLInputElement>('checkbox', { name: 'Read-only' }).checked).toBe(
        false,
      );
    });
  });

  describe('project connections (V4.7)', () => {
    const projects = [{ key: 'file:///shop', name: 'shop' }];

    it('offers to keep a new connection in the project file and sends that choice', async () => {
      const { host } = await withState(newState({ projects }));
      const drafts: ConnectionDraft[] = [];
      host.handle('save', (draft) => {
        drafts.push(draft);
        return { connectionId: 'p-1' };
      });
      const place = screen.getByLabelText<HTMLSelectElement>('Keep in');
      expect([...place.options].map((option) => option.textContent.trim())).toEqual([
        'My connections (this computer only)',
        'Project "shop" (.vscode/datanest.json, shared)',
      ]);
      expect(screen.queryByLabelText('Folder')).not.toBeNull();
      await fireEvent.change(place, { target: { value: 'file:///shop' } });
      await waitFor(() => {
        expect(screen.queryByLabelText('Folder')).toBeNull();
      });
      await fireEvent.input(field('Name'), { target: { value: 'Dev' } });
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(drafts).toHaveLength(1);
      });
      expect(drafts[0]?.project).toBe('file:///shop');
    });

    it('has no choice outside a project', async () => {
      await withState();
      expect(screen.queryByLabelText('Keep in')).toBeNull();
    });

    it('has no choice when editing a connection of the user', async () => {
      await withState(
        newState({
          projects,
          connectionId: 'c1',
          input: { name: 'L', driver: 'mysql', host: 'h' },
        }),
      );
      expect(screen.queryByLabelText('Keep in')).toBeNull();
      expect(screen.queryByLabelText('Folder')).not.toBeNull();
    });

    it('says where an edited project connection lives and hides the folder', async () => {
      await withState(
        newState({
          projects,
          connectionId: 'p-1',
          project: projects[0],
          input: { name: 'Dev', driver: 'mysql', host: 'h' },
        }),
      );
      expect(screen.getByTestId('project-note').textContent).toContain(
        'Kept in .vscode/datanest.json of the project "shop"',
      );
      expect(screen.queryByLabelText('Folder')).toBeNull();
    });
  });

  describe('session options (V4.9)', () => {
    it('keeps the section closed for a plain connection and sends nothing from it', async () => {
      const { host } = await withState();
      const drafts: ConnectionDraft[] = [];
      host.handle('save', (draft) => {
        drafts.push(draft);
        return { connectionId: 'c1' };
      });
      const section = screen
        .getByText('Session: timeouts, keep-alive, init SQL')
        .closest('details');
      expect(section?.open).toBe(false);
      await fireEvent.input(field('Name'), { target: { value: 'Local' } });
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(drafts).toHaveLength(1);
      });
      expect(drafts[0]?.input).not.toHaveProperty('options');
    });

    it('opens on a connection that sets options and sends what was typed', async () => {
      const { host } = await withState(
        newState({
          connectionId: 'c1',
          input: { name: 'L', driver: 'mysql', host: 'h', options: { timeZone: 'UTC' } },
        }),
      );
      const drafts: ConnectionDraft[] = [];
      host.handle('save', (draft) => {
        drafts.push(draft);
        return { connectionId: 'c1' };
      });
      const section = screen
        .getByText('Session: timeouts, keep-alive, init SQL')
        .closest('details');
      expect(section?.open).toBe(true);
      expect(field('Time zone').value).toBe('UTC');
      await fireEvent.input(field('Keep-alive, s'), { target: { value: '45' } });
      await fireEvent.input(screen.getByLabelText('Init SQL'), {
        target: { value: "SET SESSION sql_mode = 'ANSI'" },
      });
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(drafts).toHaveLength(1);
      });
      expect(drafts[0]?.input.options).toEqual({
        keepAlive: 45,
        timeZone: 'UTC',
        initSql: "SET SESSION sql_mode = 'ANSI'",
      });
    });

    it('shows only what the driver uses', async () => {
      await withState(newState({ input: { name: '', driver: 'sqlite', file: '/a.db' } }));
      expect(screen.queryByLabelText('Query timeout, s')).not.toBeNull();
      expect(screen.queryByLabelText('Init SQL')).not.toBeNull();
      for (const label of ['Connect timeout, s', 'Keep-alive, s', 'Time zone', 'Character set']) {
        expect(screen.queryByLabelText(label), label).toBeNull();
      }
    });

    it('marks a bad number after a save attempt and does not send it', async () => {
      const { host } = await withState();
      const save = vi.fn(() => ({ connectionId: 'c1' }));
      host.handle('save', save);
      await fireEvent.input(field('Name'), { target: { value: 'L' } });
      await fireEvent.input(field('Connect timeout, s'), { target: { value: '0' } });
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(screen.getByText('From 1 to 300 seconds')).toBeTruthy();
      });
      expect(save).not.toHaveBeenCalled();
    });
  });

  describe('visibility filter (V4.10)', () => {
    it('sends the typed patterns, schemas only for PostgreSQL', async () => {
      const { host } = await withState(
        newState({ input: { name: 'P', driver: 'postgres', host: 'h' } }),
      );
      const drafts: ConnectionDraft[] = [];
      host.handle('save', (draft) => {
        drafts.push(draft);
        return { connectionId: 'c1' };
      });
      await fireEvent.input(field('Databases'), { target: { value: 'app_*, !app_test' } });
      await fireEvent.input(field('Schemas'), { target: { value: 'public' } });
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(drafts).toHaveLength(1);
      });
      expect(drafts[0]?.input.filter).toEqual({
        databases: ['app_*', '!app_test'],
        schemas: ['public'],
      });
    });

    it('has no schemas for MySQL and no filter at all for SQLite', async () => {
      await withState();
      expect(screen.queryByLabelText('Databases')).not.toBeNull();
      expect(screen.queryByLabelText('Schemas')).toBeNull();
      await chooseDatabase('sqlite');
      await waitFor(() => {
        expect(screen.queryByText('Visible databases and schemas')).toBeNull();
      });
    });
  });
});

describe('connection form App: more databases (V6.3)', () => {
  it('lists SQL Server and ClickHouse by their names, with ClickHouse on port 8123', async () => {
    await withState(
      newState({
        drivers: [
          ...DRIVERS,
          { id: 'mssql', defaultPort: 1433, file: false },
          { id: 'clickhouse', defaultPort: 8123, file: false },
        ],
      }),
    );
    expect(driverOptions()).toEqual([
      'MySQL / MariaDB',
      'PostgreSQL',
      'SQLite',
      'Microsoft SQL Server',
      'ClickHouse',
    ]);
    await chooseDatabase('clickhouse');
    expect(screen.getByLabelText<HTMLInputElement>('Port').value).toBe('8123');
  });
});

describe('connection form App: Oracle (V6.4)', () => {
  const drivers: ConnectionFormState['drivers'] = [
    ...DRIVERS,
    { id: 'oracle', defaultPort: 1521, file: false },
  ];
  const oracle = (overrides: Partial<ConnectionFormState> = {}): ConnectionFormState =>
    newState({
      drivers,
      input: { name: 'Ora', driver: 'oracle', host: 'db', port: 1521, database: 'FREEPDB1' },
      ...overrides,
    });

  it('lists Oracle by its name and offers port 1521', async () => {
    await withState(newState({ drivers }));
    expect(driverOptions().at(-1)).toBe('Oracle');
    await chooseDatabase('oracle');
    await waitFor(() => {
      expect(field('Port').value).toBe('1521');
    });
  });

  it('filters only schemas for Oracle: its database is the service it names', async () => {
    const { host } = await withState(oracle());
    const drafts: ConnectionDraft[] = [];
    host.handle('save', (draft) => {
      drafts.push(draft);
      return { connectionId: 'c1' };
    });
    expect(screen.queryByLabelText('Databases')).toBeNull();
    await fireEvent.input(field('Schemas'), { target: { value: 'APP_*, !APP_TEST' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(drafts).toHaveLength(1);
    });
    expect(drafts[0]?.input.filter).toEqual({ schemas: ['APP_*', '!APP_TEST'] });
  });

  it('has no TLS section for Oracle and brings it back for other drivers', async () => {
    await withState(newState({ drivers }));
    expect(screen.queryByLabelText('SSL / TLS')).not.toBeNull();
    await chooseDatabase('oracle');
    await waitFor(() => {
      expect(screen.queryByLabelText('SSL / TLS')).toBeNull();
    });
    await chooseDatabase('postgres');
    await waitFor(() => {
      expect(screen.queryByLabelText('SSL / TLS')).not.toBeNull();
    });
  });

  it('drops saved TLS settings when an Oracle connection is saved', async () => {
    const { host } = await withState(
      oracle({
        connectionId: 'c1',
        input: {
          name: 'Ora',
          driver: 'oracle',
          host: 'db',
          port: 1521,
          ssl: { mode: 'require', ca: '/ca' },
        },
      }),
    );
    expect(screen.queryByLabelText('CA certificate')).toBeNull();
    const drafts: ConnectionDraft[] = [];
    host.handle('save', (draft) => {
      drafts.push(draft);
      return { connectionId: 'c1' };
    });
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(drafts).toHaveLength(1);
    });
    expect(drafts[0]?.input).toMatchObject({ driver: 'oracle', host: 'db', port: 1521 });
    expect(drafts[0]?.input).not.toHaveProperty('ssl');
  });

  it('suggests an ALTER SESSION statement as init SQL', async () => {
    await withState(oracle());
    expect(screen.getByLabelText('Init SQL').getAttribute('placeholder')).toBe(
      "ALTER SESSION SET NLS_LANGUAGE = 'AMERICAN';",
    );
  });
});

describe('connection form App: compatible servers (V6.5)', () => {
  it('lists the compatible servers of the drivers it has, after the drivers', async () => {
    await withState(newState());
    expect(screen.getByText('Compatible servers')).toBeTruthy();
    expect(compatibleOptions()).toEqual([
      'TiDB',
      'Amazon Aurora MySQL',
      'CockroachDB',
      'YugabyteDB',
      'Amazon Aurora PostgreSQL',
    ]);
  });

  it('offers none without the MySQL and PostgreSQL drivers', async () => {
    await withState(
      newState({ drivers: [{ id: 'sqlite', file: true }], input: { name: '', driver: 'sqlite' } }),
    );
    expect(compatibleOptions()).toEqual([]);
    expect(screen.queryByText('Compatible servers')).toBeNull();
  });

  it('starts CockroachDB on the PostgreSQL driver with its port, account and database', async () => {
    const { host } = await withState(
      newState({ input: { name: 'C', driver: 'mysql', host: 'h' } }),
    );
    const drafts: ConnectionDraft[] = [];
    host.handle('save', (draft) => {
      drafts.push(draft);
      return { connectionId: 'c1' };
    });
    await chooseDatabase('preset:cockroachdb');
    await waitFor(() => {
      expect(field('Port').value).toBe('26257');
    });
    expect(field('User').value).toBe('root');
    expect(
      screen.getByText('Connects with the PostgreSQL driver; saved as a PostgreSQL connection'),
    ).toBeTruthy();
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(drafts).toHaveLength(1);
    });
    expect(drafts[0]?.input).toMatchObject({
      driver: 'postgres',
      port: 26257,
      user: 'root',
      database: 'defaultdb',
    });
  });

  it('keeps what the user typed, and turns TLS on for Aurora', async () => {
    const { host } = await withState(
      newState({
        input: { name: 'A', driver: 'postgres', host: 'h', user: 'me', database: 'shop' },
      }),
    );
    const drafts: ConnectionDraft[] = [];
    host.handle('save', (draft) => {
      drafts.push(draft);
      return { connectionId: 'c1' };
    });
    await chooseDatabase('preset:aurora-mysql');
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(drafts).toHaveLength(1);
    });
    expect(drafts[0]?.input).toMatchObject({
      driver: 'mysql',
      port: 3306,
      user: 'me',
      database: 'shop',
      ssl: { mode: 'require' },
    });
  });

  it('goes back to a plain driver with its own default port', async () => {
    await withState(newState());
    await chooseDatabase('preset:tidb');
    await waitFor(() => {
      expect(field('Port').value).toBe('4000');
    });
    await chooseDatabase('mysql');
    await waitFor(() => {
      expect(field('Port').value).toBe('3306');
    });
  });

  describe('Kafka registry sign-in (V13.41)', () => {
    const KAFKA: ConnectionFormState['drivers'] = [
      ...DRIVERS,
      { id: 'kafka', defaultPort: 9092, file: false },
    ];

    async function kafkaForm(
      kafka: NonNullable<ConnectionFormState['input']['kafka']>,
      extra: Partial<ConnectionFormState> = {},
    ) {
      return await withState(
        newState({
          input: { name: 'K', driver: 'kafka', host: 'b:9092', kafka },
          drivers: KAFKA,
          ...extra,
        }),
      );
    }

    it('offers no sign-in of its own until there is a registry', async () => {
      await kafkaForm({ sasl: 'none' });
      expect(screen.queryByLabelText('Registry sign-in')).toBeNull();
      await fireEvent.input(field('Schema registry'), { target: { value: 'http://r:8081' } });
      await waitFor(() => {
        expect(screen.getByLabelText('Registry sign-in')).toBeTruthy();
      });
      expect(screen.queryByLabelText('Registry user')).toBeNull();
    });

    it('saves a user and password of its own for the registry', async () => {
      const { host } = await kafkaForm({ sasl: 'plain', registry: 'http://r:8081' });
      const drafts: ConnectionDraft[] = [];
      host.handle('save', (draft) => {
        drafts.push(draft);
        return { connectionId: 'c1' };
      });
      await fireEvent.change(screen.getByLabelText('Registry sign-in'), {
        target: { value: 'basic' },
      });
      await fireEvent.input(field('Registry user'), { target: { value: 'reg' } });
      await fireEvent.input(field('Registry password'), { target: { value: 'p4ss' } });
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(drafts).toHaveLength(1);
      });
      expect(drafts[0]?.input.kafka).toEqual({
        sasl: 'plain',
        registry: 'http://r:8081',
        registryAuth: 'basic',
        registryUser: 'reg',
      });
      expect(drafts[0]?.registrySecret).toEqual({ kind: 'set', value: 'p4ss' });
    });

    it('asks for a token alone for Bearer, and blocks Basic without a user', async () => {
      const { host } = await kafkaForm({ sasl: 'none', registry: 'http://r' });
      const save = vi.fn(() => ({ connectionId: 'c1' }));
      host.handle('save', save);
      await fireEvent.change(screen.getByLabelText('Registry sign-in'), {
        target: { value: 'bearer' },
      });
      expect(screen.queryByLabelText('Registry user')).toBeNull();
      expect(screen.getByLabelText('Registry token')).toBeTruthy();
      await fireEvent.change(screen.getByLabelText('Registry sign-in'), {
        target: { value: 'basic' },
      });
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(
          screen.getByText('Give the user the registry expects, or choose another sign-in'),
        ).toBeTruthy();
      });
      expect(save).not.toHaveBeenCalled();
    });

    it('says a secret is saved and offers to erase it, without showing it', async () => {
      await kafkaForm(
        { sasl: 'none', registry: 'http://r', registryAuth: 'bearer' },
        { connectionId: 'c1', hasStoredRegistrySecret: true },
      );
      expect(screen.getByText('Saved; leave empty to keep it')).toBeTruthy();
      expect(screen.getByLabelText('Erase the saved registry password or token')).toBeTruthy();
      expect(field('Registry token').value).toBe('');
    });
  });

  describe('Redis (V7.1)', () => {
    const REDIS: ConnectionFormState['drivers'] = [
      ...DRIVERS,
      { id: 'redis', defaultPort: 6379, file: false },
    ];

    async function redisForm(
      input: ConnectionFormState['input'] = {
        name: 'Cache',
        driver: 'redis',
        host: 'h',
        port: 6379,
      },
      extra: Partial<ConnectionFormState> = {},
    ) {
      return await withState(newState({ input, drivers: REDIS, ...extra }));
    }

    it('offers Redis with its default port and a database number', async () => {
      await withState(newState({ drivers: REDIS }));
      expect(driverOptions()).toContain('Redis');
      await chooseDatabase('redis');
      await waitFor(() => {
        expect(field('Port').value).toBe('6379');
      });
      expect(field('Database number').placeholder).toBe('0');
      expect(screen.getByLabelText('Topology')).toBeTruthy();
      expect(screen.getByLabelText('Init commands')).toBeTruthy();
      expect(screen.queryByLabelText('Query timeout')).toBeNull();
    });

    it('asks for the master and the Sentinel password in Sentinel mode, and saves them', async () => {
      const { host } = await redisForm();
      const drafts: ConnectionDraft[] = [];
      host.handle('save', (draft) => {
        drafts.push(draft);
        return { connectionId: 'c1' };
      });
      await fireEvent.change(screen.getByLabelText('Topology'), { target: { value: 'sentinel' } });
      await waitFor(() => {
        expect(field('Port').value).toBe('26379');
      });
      await fireEvent.input(field('Master name'), { target: { value: 'mymaster' } });
      await fireEvent.input(field('Other Sentinels'), { target: { value: 's2:26380' } });
      await fireEvent.input(field('Sentinel password'), { target: { value: 'spw' } });
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(drafts).toHaveLength(1);
      });
      expect(drafts[0]?.input).toMatchObject({
        driver: 'redis',
        port: 26379,
        redis: { mode: 'sentinel', masterName: 'mymaster', nodes: [{ host: 's2', port: 26380 }] },
      });
      expect(drafts[0]?.sentinelPassword).toEqual({ kind: 'set', value: 'spw' });
    });

    it('blocks saving a Sentinel connection without a master name', async () => {
      const { host } = await redisForm({
        name: 'C',
        driver: 'redis',
        host: 'h',
        redis: { mode: 'sentinel' },
      });
      const save = vi.fn(() => ({ connectionId: 'c1' }));
      host.handle('save', save);
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(screen.getByText('Enter the name of the master')).toBeTruthy();
      });
      expect(save).not.toHaveBeenCalled();
    });

    it('says a Sentinel password is stored and offers to remove it', async () => {
      await redisForm(
        { name: 'C', driver: 'redis', host: 'h', redis: { mode: 'sentinel', masterName: 'm' } },
        { connectionId: 'c1', hasStoredSentinelPassword: true },
      );
      expect(screen.getByText('A Sentinel password is saved; leave empty to keep it')).toBeTruthy();
      expect(screen.getByLabelText('Remove the saved Sentinel password')).toBeTruthy();
    });

    it('hides SSH for a cluster and says why', async () => {
      await redisForm({ name: 'C', driver: 'redis', host: 'h', redis: { mode: 'cluster' } });
      expect(screen.getByTestId('redis-ssh-note')).toBeTruthy();
      expect(screen.queryByLabelText('Connect through an SSH tunnel')).toBeNull();
      expect(screen.getByLabelText('Other cluster nodes')).toBeTruthy();
      expect(screen.queryByLabelText('Master name')).toBeNull();
    });

    it('marks a database that is not a number', async () => {
      const { host } = await redisForm();
      host.handle(
        'save',
        vi.fn(() => ({ connectionId: 'c1' })),
      );
      await fireEvent.input(field('Database number'), { target: { value: 'cache' } });
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(screen.getByText('The database is a number: 0, 1, 2…')).toBeTruthy();
      });
    });
  });
  describe('MongoDB (V7.5)', () => {
    const MONGO: ConnectionFormState['drivers'] = [
      ...DRIVERS,
      { id: 'mongodb', defaultPort: 27017, file: false },
    ];

    async function mongoForm(
      input: ConnectionFormState['input'] = {
        name: 'Shop',
        driver: 'mongodb',
        host: 'h',
        port: 27017,
      },
    ) {
      return await withState(newState({ input, drivers: MONGO }));
    }

    it('offers MongoDB with its default port, its sign-in fields and no init commands', async () => {
      await withState(newState({ drivers: MONGO }));
      await chooseDatabase('mongodb');
      await waitFor(() => {
        expect(field('Port').value).toBe('27017');
      });
      expect(screen.getByLabelText('Servers')).toBeTruthy();
      expect(screen.getByLabelText('Authentication database')).toBeTruthy();
      expect(screen.getByLabelText('Sign-in')).toBeTruthy();
      expect(screen.queryByLabelText('Init SQL')).toBeNull();
      expect(screen.queryByLabelText('Init commands')).toBeNull();
      expect(screen.queryByLabelText('Replica set name')).toBeNull();
    });

    it('saves a replica set with its name, members and sign-in', async () => {
      const { host } = await mongoForm();
      const drafts: ConnectionDraft[] = [];
      host.handle('save', (draft) => {
        drafts.push(draft);
        return { connectionId: 'c1' };
      });
      await fireEvent.change(screen.getByLabelText('Servers'), { target: { value: 'replicaSet' } });
      await fireEvent.input(field('Replica set name'), { target: { value: 'rs0' } });
      await fireEvent.input(field('Other members'), { target: { value: 'b:27018, c' } });
      await fireEvent.input(field('Authentication database'), { target: { value: 'admin' } });
      await fireEvent.change(screen.getByLabelText('Sign-in'), {
        target: { value: 'SCRAM-SHA-256' },
      });
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(drafts).toHaveLength(1);
      });
      expect(drafts[0]?.input).toMatchObject({
        driver: 'mongodb',
        mongo: {
          mode: 'replicaSet',
          replicaSet: 'rs0',
          nodes: [{ host: 'b', port: 27018 }, { host: 'c' }],
          authSource: 'admin',
          authMechanism: 'SCRAM-SHA-256',
        },
      });
      expect(screen.getByTestId('redis-ssh-note').textContent).toContain('replica sets');
    });

    it('asks for no port and turns TLS on for an SRV record, and saves (V18)', async () => {
      const { host } = await mongoForm({
        name: 'Atlas',
        driver: 'mongodb',
        host: 'c.example.net',
        port: 27017,
      });
      const drafts: ConnectionDraft[] = [];
      host.handle('save', (draft) => {
        drafts.push(draft);
        return { connectionId: 'c1' };
      });
      const servers = screen.getByLabelText('Servers');
      await fireEvent.change(servers, { target: { value: 'srv' } });
      expect(screen.queryByLabelText('Port')).toBeNull();
      expect(screen.getByText(/without a port/)).toBeTruthy();
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(drafts).toHaveLength(1);
      });
      expect(drafts[0]?.input).toMatchObject({
        mongo: { mode: 'srv' },
        ssl: { mode: 'verify-full' },
      });
      expect(drafts[0]?.input).not.toHaveProperty('port');
      await fireEvent.change(servers, { target: { value: 'direct' } });
      expect(field('Port').value).toBe('27017');
    });

    it('saves a replica set without the proxy that was on for one server (V18)', async () => {
      const { host } = await mongoForm({ name: 'S', driver: 'mongodb', host: 'h', port: 27017 });
      const drafts: ConnectionDraft[] = [];
      host.handle('save', (draft) => {
        drafts.push(draft);
        return { connectionId: 'c1' };
      });
      await fireEvent.click(screen.getByTestId('use-proxy'));
      await fireEvent.input(screen.getByTestId('proxy-host'), { target: { value: 'p' } });
      await fireEvent.change(screen.getByLabelText('Servers'), { target: { value: 'replicaSet' } });
      expect(screen.queryByTestId('use-proxy')).toBeNull();
      expect(screen.getByTestId('redis-ssh-note').textContent).toContain('or a proxy');
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(drafts).toHaveLength(1);
      });
      expect(drafts[0]?.input).not.toHaveProperty('proxy');
    });

    it('marks a member that is not host:port', async () => {
      const { host } = await mongoForm({
        name: 'S',
        driver: 'mongodb',
        host: 'h',
        mongo: { mode: 'replicaSet' },
      });
      const save = vi.fn(() => ({ connectionId: 'c1' }));
      host.handle('save', save);
      await fireEvent.input(field('Other members'), { target: { value: 'b:port' } });
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => {
        expect(screen.getByText('Write each node as host or host:port')).toBeTruthy();
      });
      expect(save).not.toHaveBeenCalled();
    });

    it('fills the MongoDB fields from a pasted URL', async () => {
      await mongoForm({ name: '', driver: 'mysql', host: '' });
      await fireEvent.input(screen.getByLabelText('Connection URL'), {
        target: { value: 'mongodb://u:p@a:27017,b/shop?replicaSet=rs0' },
      });
      await fireEvent.click(screen.getByRole('button', { name: 'Fill' }));
      await waitFor(() => {
        expect(field('Replica set name').value).toBe('rs0');
      });
      expect(field('Other members').value).toBe('b');
      expect(field('Host').value).toBe('a');
    });
  });
});
