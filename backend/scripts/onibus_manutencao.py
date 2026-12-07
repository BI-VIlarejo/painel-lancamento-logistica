"""Script agendável (cron 5 em 5 min) de manutenção do módulo Controle do Ônibus.

Ações idempotentes:
- Fecha viagens abertas há mais de ONIBUS_FECHAMENTO_AUTOMATICO_MIN (90 min) com saída automática.
- Apaga fotos de evidência expiradas (15 dias), preservando embarques/tentativas via ON DELETE SET NULL.
- Marca como VENCIDA pendências de viagens encerradas há mais de 24 horas.

Uso:
    cd LancamentoLogistica/backend && .venv/bin/python -m scripts.onibus_manutencao
"""

from __future__ import annotations

import json
import sys

from app.core.database import dispose_engine, get_session_factory
from app.modules.onibus.terminal_service import run_maintenance


def main() -> int:
    factory = get_session_factory()
    if factory is None:
        raise RuntimeError("OP_LOGISTICA_DATABASE_URL não está configurada.")
    try:
        with factory() as db:
            summary = run_maintenance(db)
    finally:
        dispose_engine()
    print(json.dumps(summary, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
