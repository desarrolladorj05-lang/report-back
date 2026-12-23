# Ventas comerciales

## Endpoint

| Metodo | Ruta | Autenticacion | Parametros |
|---|---|---|---|
| `GET` | `/api/report/commercial-sales` | JWT y menu `/ventas-comercial` | `dateFrom`, `dateTo` |

Ambas fechas deben ser ISO y el rango no puede superar 31 dias. El resultado
incluye el periodo, las sedes y productos presentes en el rango, y filas con
fecha, sede, producto, importe y galones.

```http
GET /api/report/commercial-sales?dateFrom=2026-09-01&dateTo=2026-09-16 HTTP/1.1
Authorization: Bearer <accessToken>
```

El backend limita la consulta a las sedes asignadas al usuario. La funcion SQL
`sp_commercial_sales_report` debe instalarse manualmente en cada base tenant;
su contrato tipado vive en
`src/database/procedures-documentation/commercial-sales-report.ts`.
