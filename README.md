# Robô de avisos do Keep financeiro

Confere a cada 5 minutos se um colega adicionou uma nota nova da equipe no
[Keep financeiro](https://keep-financeiro.web.app) e manda um aviso (notificação)
para os aparelhos de quem ligou os avisos no site.

- Também sincroniza a agenda de cada pessoa com o Google Agenda dele (`agenda.mjs`), para
  quem ligou no site, e manda o lembrete 1 dia e 1 hora antes de cada agendamento.
  Os registros deste robô são públicos: ele só escreve contagens, nunca nomes ou títulos.
- Nota privada nunca gera aviso, e quem escreveu não recebe o próprio aviso.
- Nenhum dado da equipe fica neste repositório. A chave de acesso ao banco fica no segredo
  `FIREBASE_SERVICE_ACCOUNT` do GitHub (Settings → Secrets and variables → Actions).
  O par de chaves dos avisos é criado pelo robô na primeira vez e fica guardado no banco.
- O código do site e as regras do banco ficam no repositório privado `keep-financeiro`
  (cópia deste robô em `ferramentas/avisos/`).

Para rodar na hora: aba **Actions** → **Avisar nota nova** → **Run workflow**.
