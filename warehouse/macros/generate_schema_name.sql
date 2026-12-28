-- dbt's default macro prefixes custom schemas with target.schema (silver_silver,
-- silver_gold). We want literal `silver` and `gold` schemas so the SQL quality
-- probe and Python services can reference them directly.
{% macro generate_schema_name(custom_schema_name, node) -%}
    {%- if custom_schema_name is none -%}
        {{ target.schema }}
    {%- else -%}
        {{ custom_schema_name | trim }}
    {%- endif -%}
{%- endmacro %}
