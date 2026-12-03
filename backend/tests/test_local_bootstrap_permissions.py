"""Testes da matriz local de permissões carregada pelo bootstrap DEV."""

import unittest

from app.modules.access_control.models import Permissao
from app.modules.access_control.service import _PROFILE_ASSIGNMENT_LEVELS
from scripts.local_dev_bootstrap import PERMISSION_SEED, _profile_permissions


class LocalBootstrapPermissionTests(unittest.TestCase):
    def setUp(self) -> None:
        self.permissions = [
            Permissao(
                id_permissao=index,
                codigo=f"{resource}:{action}",
            )
            for index, (resource, action, _description) in enumerate(
                PERMISSION_SEED,
                start=1,
            )
        ]

    def test_managers_directors_and_developers_receive_all_local_actions(self) -> None:
        all_codes = {permission.codigo for permission in self.permissions}

        for profile_code in ("DEV", "GESTOR", "DIRETORIA"):
            with self.subTest(profile=profile_code):
                granted = {
                    permission.codigo
                    for permission in _profile_permissions(
                        profile_code=profile_code,
                        permissions=self.permissions,
                    )
                }
                self.assertEqual(granted, all_codes)

    def test_operator_receives_expected_pilot_permissions(self) -> None:
        granted = {
            permission.codigo
            for permission in _profile_permissions(
                profile_code="OPERADOR",
                permissions=self.permissions,
            )
        }

        self.assertEqual(
            granted,
            {
                "CADASTROS:ADMINISTRAR",
                "ENTREGAS_DIARIAS:VER",
                "ENTREGAS_DIARIAS:CRIAR",
                "ENTREGAS_DIARIAS:EDITAR_RASCUNHO",
                "FEEDBACK_CLIENTES:ACESSAR",
                "FEEDBACK_CLIENTES:VER",
                "FEEDBACK_CLIENTES:CRIAR",
                "FEEDBACK_CLIENTES:EXPORTAR",
            },
        )

    def test_rh_and_supervisao_profiles_are_strictly_scoped_to_onibus(self) -> None:
        rh_granted = {
            permission.codigo
            for permission in _profile_permissions(
                profile_code="RH",
                permissions=self.permissions,
            )
        }
        self.assertEqual(
            rh_granted,
            {
                "ONIBUS:VER",
                "ONIBUS:REGISTRAR_MANUAL",
                "ONIBUS:EXPORTAR",
                "ONIBUS:ADMINISTRAR",
            },
        )

        supervisao_granted = {
            permission.codigo
            for permission in _profile_permissions(
                profile_code="SUPERVISAO",
                permissions=self.permissions,
            )
        }
        self.assertEqual(
            supervisao_granted,
            {
                "ONIBUS:VER",
                "ONIBUS:REGISTRAR_MANUAL",
            },
        )

        self.assertEqual(_PROFILE_ASSIGNMENT_LEVELS["SUPERVISAO"], 0)
        self.assertEqual(_PROFILE_ASSIGNMENT_LEVELS["RH"], 1)


if __name__ == "__main__":
    unittest.main()
